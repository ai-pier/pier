import type { CaptainInboxBucket, CaptainInboxPriority } from './model.ts';

export interface InboxRuleClassification {
  bucket: CaptainInboxBucket;
  priority: CaptainInboxPriority;
  shouldSurface: boolean;
}

const ACTION_NEEDED_PATTERNS: readonly RegExp[] = [
  /请确认|请拍板|请决定|需要你的确认|需要你决定|是否继续|是否提交|请选择|方案\s*[A-Z1-9]/i,
  /\b(?:please confirm|needs? (?:your )?(?:approval|decision|input)|should (?:i|we) proceed|which option|awaiting confirmation)\b/i,
  /[？?]\s*$/u,
];

const REVIEW_PATTERNS: readonly RegExp[] = [
  /已完成|已通过|回归通过|测试通过|待验收|请验收|请评审|可合并|ready for review|all tests pass/i,
];

export function classifyUpstreamTurn(input: {
  eventType: string;
  text: string;
}): InboxRuleClassification {
  if (input.eventType === 'turn.failed') {
    return {
      bucket: 'action_needed',
      priority: 'high',
      shouldSurface: true,
    };
  }
  const trimmed = input.text.trim();
  if (!trimmed) {
    return {
      bucket: 'filtered',
      priority: 'low',
      shouldSurface: false,
    };
  }
  if (ACTION_NEEDED_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return {
      bucket: 'action_needed',
      priority: 'high',
      shouldSurface: true,
    };
  }
  if (REVIEW_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return {
      bucket: 'review',
      priority: 'normal',
      shouldSurface: true,
    };
  }
  return {
    bucket: 'filtered',
    priority: 'low',
    shouldSurface: false,
  };
}
