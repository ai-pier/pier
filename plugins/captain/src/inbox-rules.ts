import type {
  CaptainDigestEntryKind,
  CaptainInboxBucket,
  CaptainInboxPriority,
  CaptainTriageVerdict,
} from './model.ts';
import {
  analyzeTurnDiscourse,
  stripPoliteClosingQuestions,
  type TurnDiscourseAnalysis,
} from './triage-analyzer.ts';

export { stripPoliteClosingQuestions };

export type CaptainTurnCategory =
  | 'option_choice'
  | 'high_risk_confirmation'
  | 'confirmation'
  | 'blocker'
  | 'milestone'
  | 'completed_report'
  | 'progress_report';

export interface InboxRuleClassification {
  verdict: CaptainTriageVerdict;
  bucket: CaptainInboxBucket;
  priority: CaptainInboxPriority;
  shouldSurface: boolean;
  category: CaptainTurnCategory;
  digestKind?: CaptainDigestEntryKind;
  notableMilestone?: boolean;
  reason: string;
}

const MILESTONE_PATTERNS: readonly RegExp[] = [
  /里程碑|全部任务已完成|发布完成|上线完成|正式发版完成|milestone reached|release complete|deployment complete/i,
];

const COMPLETION_PATTERNS: readonly RegExp[] = [
  /已完成|已经完成|开发完成|修复完成|重构完成|已提交|已合并|已推送|已部署|测试通过|全部通过|回归通过|构建通过|编译通过|单测通过|lint\s*通过|ci\s*通过|已修复并验证/i,
  /\b(?:all tests? pass(?:ed|ing)?|tests? passed|build (?:succeeded|passed)|committed|merged|pushed|deployed|completed|finished)\b/i,
];

const PROGRESS_PATTERNS: readonly RegExp[] = [
  /进展同步|进度更新|阶段性|正在处理|进行中|同步一下|汇报|summary:|progress:|status:|update:/i,
];

export function inferTurnCategoryFromAnalysis(
  analysis: TurnDiscourseAnalysis,
): CaptainTurnCategory {
  if (!analysis.normalizedText) return 'progress_report';

  const { speechAct, distinctOptionKeys, hasExplicitMultiChoicePrompt } = analysis;

  if (speechAct.hasHighRiskDirective && !speechAct.isUnilateralParentHandoff) {
    return 'high_risk_confirmation';
  }

  // Structural gate for option_tradeoff:
  // 1. >= 2 distinct mutually-exclusive option keys OR explicit multi-choice prompt
  // 2. User-directed choice/decision speech act
  // 3. NOT an execution/confirmation receipt and NOT a unilateral parent handoff
  const hasMultipleBranches = distinctOptionKeys.length >= 2 || hasExplicitMultiChoicePrompt;
  const hasDecisionPrompt = speechAct.hasUserChoicePrompt || speechAct.hasUserConfirmPrompt;
  if (
    hasMultipleBranches &&
    hasDecisionPrompt &&
    !speechAct.isAcknowledgmentOrReceipt &&
    !speechAct.isUnilateralParentHandoff
  ) {
    return 'option_choice';
  }

  if (speechAct.hasUserConfirmPrompt && !speechAct.isUnilateralParentHandoff) {
    return 'confirmation';
  }

  if (speechAct.hasUnresolvedUserBlocker && !speechAct.isUnilateralParentHandoff) {
    return 'blocker';
  }

  const core = analysis.normalizedText;
  if (MILESTONE_PATTERNS.some((p) => p.test(core))) return 'milestone';
  if (COMPLETION_PATTERNS.some((p) => p.test(core))) return 'completed_report';
  if (PROGRESS_PATTERNS.some((p) => p.test(core))) return 'progress_report';
  return 'progress_report';
}

export function inferTurnCategory(text: string): CaptainTurnCategory {
  return inferTurnCategoryFromAnalysis(analyzeTurnDiscourse(text));
}

export function classifyDiscourseAnalysis(input: {
  eventType: string;
  analysis: TurnDiscourseAnalysis;
}): InboxRuleClassification {
  if (input.eventType === 'turn.failed' || input.eventType === 'session.failed') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'urgent',
      shouldSurface: true,
      category: 'blocker',
      reason: 'turn_failed_l0',
    };
  }

  if (!input.analysis.rawCoreText) {
    return {
      verdict: 'ignore',
      bucket: 'filtered',
      priority: 'low',
      shouldSurface: false,
      category: 'progress_report',
      digestKind: 'filtered',
      reason: 'empty_reply',
    };
  }

  const category = inferTurnCategoryFromAnalysis(input.analysis);

  if (category === 'high_risk_confirmation') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'urgent',
      shouldSurface: true,
      category,
      reason: 'high_risk_confirmation',
    };
  }

  if (category === 'option_choice') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'high',
      shouldSurface: true,
      category,
      reason: 'option_tradeoff',
    };
  }

  if (category === 'confirmation') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'high',
      shouldSurface: true,
      category,
      reason: 'explicit_confirmation',
    };
  }

  if (category === 'blocker') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'high',
      shouldSurface: true,
      category,
      reason: 'blocker_or_ambiguity',
    };
  }

  // Routine completion, test pass, status sync, receipts, or polite closing questions NEVER enter open decisions.
  if (category === 'milestone') {
    return {
      verdict: 'digest',
      bucket: 'info',
      priority: 'normal',
      shouldSurface: false,
      category,
      digestKind: 'completed',
      notableMilestone: true,
      reason: 'milestone_digest',
    };
  }

  if (category === 'completed_report') {
    return {
      verdict: 'digest',
      bucket: 'info',
      priority: 'low',
      shouldSurface: false,
      category,
      digestKind: 'completed',
      notableMilestone: false,
      reason: 'completed_progress_digest',
    };
  }

  return {
    verdict: 'digest',
    bucket: 'info',
    priority: 'low',
    shouldSurface: false,
    category: 'progress_report',
    digestKind: 'progress',
    notableMilestone: false,
    reason: 'routine_progress_digest',
  };
}

export function classifyUpstreamTurn(input: {
  eventType: string;
  text: string;
}): InboxRuleClassification {
  if (input.eventType === 'turn.failed' || input.eventType === 'session.failed') {
    return {
      verdict: 'decision',
      bucket: 'action_needed',
      priority: 'urgent',
      shouldSurface: true,
      category: 'blocker',
      reason: 'turn_failed_l0',
    };
  }
  const trimmed = input.text.trim();
  if (!trimmed) {
    return {
      verdict: 'ignore',
      bucket: 'filtered',
      priority: 'low',
      shouldSurface: false,
      category: 'progress_report',
      digestKind: 'filtered',
      reason: 'empty_reply',
    };
  }
  return classifyDiscourseAnalysis({
    eventType: input.eventType,
    analysis: analyzeTurnDiscourse(trimmed),
  });
}
