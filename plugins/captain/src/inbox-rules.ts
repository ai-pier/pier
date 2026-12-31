import type {
  CaptainDigestEntryKind,
  CaptainInboxBucket,
  CaptainInboxPriority,
  CaptainTriageVerdict,
} from './model.ts';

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

const POLITE_CLOSING_PATTERNS: readonly RegExp[] = [
  /(?:如果|若)?还有(?:什么|任何|其他)?(?:需要(?:我)?(?:帮忙|协助|处理|做|继续|调整|补充|查看)的?|问题|需求)(?:吗|么)?[？?。!！\s]*$/iu,
  /需要我(?:再|继续)?(?:帮忙|协助|做|处理)(?:什么|别的|其他(?:事情|任务)?)?(?:吗|么)?[？?。!！\s]*$/iu,
  /如(?:果)?有(?:任何|其他)?(?:问题|需要|建议).*?(?:随时)?(?:告诉我|联系我|回复我)[。!！\s]*$/iu,
  /(?:请|可以)?(?:随时)?告诉我(?:下一步|需要做什么)?[。!！\s]*$/iu,
  /(?:is there )?anything else (?:i can|you(?:'d| would) like me to) (?:help(?: you)? with|do)\??\s*$/i,
  /let me know if (?:you need|there(?:'s| is)) anything else[.!?]?\s*$/i,
  /would you like me to help with anything else\??\s*$/i,
  /shall i help with anything else\??\s*$/i,
];

const OPTION_TRADEOFF_PATTERNS: readonly RegExp[] = [
  /方案\s*[A-Z1-9]/i,
  /选项\s*[A-Z1-9]/i,
  /二选一|三选一|多选一|如何取舍|需要取舍|怎么选|选哪个|选哪一个/i,
  /请(?:你)?(?:选择|拍板|决定|裁决|定夺)/i,
  /\b(?:option\s*[A-Z1-9]|which option|choose between|trade-?off|should (?:i|we) (?:use|choose|pick|go with))\b/i,
];

const HIGH_RISK_CONFIRMATION_PATTERNS: readonly RegExp[] = [
  /(?:请|需要你?(?:的)?)(?:确认|拍板|审批|授权).{0,24}(?:签署|合同|发布|上线|合并|删除|清空|覆盖|回滚|强制|生产|不可逆|迁移|扣款|支付)/i,
  /(?:高风险|不可逆|破坏性|生产环境|强制推送|删除数据).{0,24}(?:请确认|是否继续|是否执行|需要确认|请拍板)/i,
  /\b(?:breaking change|force push|drop table|delete production|irreversible|production release|sign contract)\b/i,
];

const EXPLICIT_CONFIRMATION_PATTERNS: readonly RegExp[] = [
  /需要你(?:的)?(?:确认|拍板|决定|授权|审批)/i,
  /请(?:你)?确认(?:是否|一下|方案|继续|执行|处理|如何|接下来|采取|采用|签署|发布|上线|合并|删除|覆盖|回滚)/i,
  /是否(?:继续|执行|提交|发布|上线|合并|删除|覆盖|回滚|签署|切换|强制|采用|启用|保留|关闭|修改)/i,
  /\b(?:please confirm(?: whether| if| before| to)?|needs? (?:your )?(?:approval|decision|confirmation|sign-?off)|awaiting (?:your )?(?:confirmation|approval|decision)|should (?:i|we) proceed)\b/i,
];

const BLOCKER_PATTERNS: readonly RegExp[] = [
  /无法自行决定|存在歧义|信息不足无法继续|缺少(?:关键)?(?:凭证|权限|配置|参数|密钥|token)|被阻塞|卡住无法继续/i,
  /\b(?:blocked on|cannot proceed without|unable to proceed without|missing (?:credentials|permission|config|secret|api key)|ambiguous requirement)\b/i,
];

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

export function stripPoliteClosingQuestions(text: string): string {
  let cleaned = text.trim();
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const pattern of POLITE_CLOSING_PATTERNS) {
      const next = cleaned.replace(pattern, '').trim();
      if (next !== cleaned) {
        cleaned = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return cleaned;
}

export function inferTurnCategory(text: string): CaptainTurnCategory {
  const core = stripPoliteClosingQuestions(text);
  if (!core) return 'progress_report';
  if (HIGH_RISK_CONFIRMATION_PATTERNS.some((p) => p.test(core))) return 'high_risk_confirmation';
  if (OPTION_TRADEOFF_PATTERNS.some((p) => p.test(core))) return 'option_choice';
  if (EXPLICIT_CONFIRMATION_PATTERNS.some((p) => p.test(core))) return 'confirmation';
  if (BLOCKER_PATTERNS.some((p) => p.test(core))) return 'blocker';
  if (MILESTONE_PATTERNS.some((p) => p.test(core))) return 'milestone';
  if (COMPLETION_PATTERNS.some((p) => p.test(core))) return 'completed_report';
  if (PROGRESS_PATTERNS.some((p) => p.test(core))) return 'progress_report';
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

  const core = stripPoliteClosingQuestions(trimmed);
  const category = inferTurnCategory(core);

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

  // Routine completion, test pass, status sync, or polite closing questions NEVER enter open decisions.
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
