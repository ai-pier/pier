import { cleanMarkdownText } from './markdown-text.ts';
import type {
  CaptainDigestEntryKind,
  CaptainInboxBucket,
  CaptainInboxPriority,
  CaptainTriageVerdict,
} from './model.ts';
import { stripPoliteClosingQuestions } from './triage-analyzer.ts';

export { stripPoliteClosingQuestions };

export type CaptainTurnCategory = 'blocker' | 'milestone' | 'completed_report' | 'progress_report';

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

/**
 * Classifies non-L0 text strictly into digest categories (`milestone` / `completed_report` /
 * `progress_report`). Never attempts to guess user decisions from prose heuristics —
 * semantic judgment belongs exclusively to the Captain via `<pier-captain-watch-events>`.
 */
export function inferTurnCategory(text: string): CaptainTurnCategory {
  const core = cleanMarkdownText(stripPoliteClosingQuestions(text));
  if (!core) return 'progress_report';
  if (MILESTONE_PATTERNS.some((p) => p.test(core))) return 'milestone';
  if (COMPLETION_PATTERNS.some((p) => p.test(core))) return 'completed_report';
  return 'progress_report';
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

  const core = stripPoliteClosingQuestions(input.text);
  if (!core) {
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

  const category = inferTurnCategory(core);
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
