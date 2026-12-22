import {
  PDF_ARTIFACT_PREVIEW,
  ROUND_1_PROMPT,
  ROUND_1_TABLE,
  type LiveRuleOption,
  type LiveSimMessage,
  type LiveTreeNode,
} from './live-workbench-data.ts';

export function createInitialNodes(): LiveTreeNode[] {
  return [
    {
      id: 'coord',
      title: { zh: '主控协调器', en: 'Coordinator' },
      badge: { zh: '空闲', en: 'Idle' },
      status: 'idle',
      isCoordinator: true,
    },
  ];
}

export function createRound1RunningNodes(
  phase: 'start' | 'dispatch' | 'partial' | 'relay',
): LiveTreeNode[] {
  if (phase === 'start') {
    return [
      {
        id: 'coord',
        title: { zh: '主控协调器', en: 'Coordinator' },
        badge: { zh: '运行中', en: 'Running' },
        status: 'running',
        isCoordinator: true,
      },
    ];
  }
  const coreDone = phase === 'partial' || phase === 'relay';
  const researchDone = phase === 'relay';
  const base: LiveTreeNode[] = [
    {
      id: 'coord',
      title: { zh: '主控协调器', en: 'Coordinator' },
      badge:
        phase === 'relay'
          ? { zh: '接力汇总', en: 'Relaying' }
          : { zh: '派发中', en: 'Dispatching' },
      status: 'running',
      isCoordinator: true,
    },
    {
      id: 'r1-core',
      title: { zh: '核心收尾', en: 'Core Polish' },
      meta: { zh: 'Mac', en: 'Mac' },
      badge: coreDone ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(coreDone ? { badgeTone: 'good' as const } : {}),
      status: coreDone ? 'done' : 'running',
    },
    {
      id: 'r1-research',
      title: { zh: '竞品调研（非代码）', en: 'Research (Non-code)' },
      meta: { zh: '已隐 Git', en: 'Git hidden' },
      badge: researchDone ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(researchDone ? { badgeTone: 'good' as const } : {}),
      status: researchDone ? 'done' : 'running',
    },
    {
      id: 'r1-metrics',
      title: { zh: '数据校验', en: 'Metrics Check' },
      meta: { zh: 'Linux', en: 'Linux' },
      badge: coreDone ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(coreDone ? { badgeTone: 'good' as const } : {}),
      status: coreDone ? 'done' : 'running',
    },
  ];
  if (phase === 'relay') {
    base.push({
      id: 'r1-summary',
      title: { zh: '汇总定稿', en: 'Final Summary' },
      badge: { zh: '接力中', en: 'Relaying' },
      badgeTone: 'info',
      status: 'running',
    });
  }
  return base;
}

export function createRound1DoneNodes(): LiveTreeNode[] {
  return [
    {
      id: 'coord',
      title: { zh: '主控协调器', en: 'Coordinator' },
      badge: { zh: '待命', en: 'Ready' },
      status: 'done',
      isCoordinator: true,
    },
    {
      id: 'r1-core',
      title: { zh: '核心收尾', en: 'Core Polish' },
      meta: { zh: 'Mac', en: 'Mac' },
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
    {
      id: 'r1-research',
      title: { zh: '竞品调研（非代码）', en: 'Research (Non-code)' },
      meta: { zh: '已隐 Git', en: 'Git hidden' },
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
    {
      id: 'r1-metrics',
      title: { zh: '数据校验', en: 'Metrics Check' },
      meta: { zh: 'Linux', en: 'Linux' },
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
    {
      id: 'r1-summary',
      title: { zh: '汇总定稿', en: 'Final Summary' },
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
  ];
}

export const ROUND_1_DISPATCH_MSG: LiveSimMessage = {
  id: 'r1-dispatch',
  role: 'coordinator',
  text: {
    zh: '已拆为 3 条并发子会话（非代码调研线已自动隐藏 Git，0 秒非阻塞）：',
    en: 'Dispatched 3 parallel child sessions (Git hidden in non-code dir, non-blocking):',
  },
  dispatchChips: [
    { id: 'r1-core', label: { zh: '核心收尾', en: 'Core Polish' }, status: 'running' },
    {
      id: 'r1-research',
      label: { zh: '竞品调研（非代码）', en: 'Research (Non-code)' },
      status: 'running',
    },
    { id: 'r1-metrics', label: { zh: '数据校验', en: 'Metrics Check' }, status: 'running' },
  ],
};

export const ROUND_1_RELAY_MSG: LiveSimMessage = {
  id: 'r1-relay',
  role: 'event',
  text: {
    zh: '收到 3 条子会话精简 receipt → 主控自动唤醒并派发汇总定稿',
    en: 'Received 3 compact receipts → coordinator auto-woke and dispatched Final Summary',
  },
};

export const ROUND_1_DONE_MSG: LiveSimMessage = {
  id: 'r1-done',
  role: 'coordinator',
  text: {
    zh: '第 1 轮汇总完成（常规详尽表格 + 默认档位）。点击下方卡片可预览产物：',
    en: 'Round 1 finished (standard verbose table + default effort). Click below to preview:',
  },
  verboseTable: ROUND_1_TABLE,
  artifactLabel: PDF_ARTIFACT_PREVIEW.fileName,
};

export function createRound1DoneMessages(): LiveSimMessage[] {
  return [
    { id: 'r1-user', role: 'user', text: ROUND_1_PROMPT },
    {
      ...ROUND_1_DISPATCH_MSG,
      dispatchChips: ROUND_1_DISPATCH_MSG.dispatchChips?.map((c) => ({ ...c, status: 'done' })),
    },
    ROUND_1_RELAY_MSG,
    ROUND_1_DONE_MSG,
  ];
}

export interface Round2BranchPlan {
  readonly dispatchNodes: LiveTreeNode[];
  readonly dispatchMsg: LiveSimMessage;
  readonly doneNodes: LiveTreeNode[];
  readonly doneMsg: LiveSimMessage;
  readonly patchInboundAckRevoked?: {
    readonly msgId: string;
    readonly ackText: { zh: string; en: string };
  };
}

export function buildRound2Plan(rule: LiveRuleOption): Round2BranchPlan {
  if (rule.kind === 'overlay') {
    const ov = rule.overlayRule;
    return {
      dispatchNodes: [
        {
          id: 'coord',
          title: { zh: '主控协调器', en: 'Coordinator' },
          badge: { zh: '直达排查', en: 'Triaging' },
          status: 'running',
          isCoordinator: true,
        },
        {
          id: 'r3-overlay-inbound',
          title: ov.round2ChildNodeTitle,
          badge: ov.round2AckAttached,
          badgeTone: 'warn',
          memoryTag: true,
          status: 'running',
        },
      ],
      dispatchMsg: {
        id: 'r3-inbound-burst',
        role: 'inbound',
        text: ov.round2InboundBubble,
        inboundMeta: ov.round2InboundMeta,
        inboundAckState: 'attached',
        inboundAckText: ov.round2AckAttached,
      },
      doneNodes: [
        {
          id: 'coord',
          title: { zh: '主控协调器', en: 'Coordinator' },
          badge: { zh: '已收口', en: 'Resolved' },
          status: 'done',
          isCoordinator: true,
        },
        {
          id: 'r3-overlay-inbound',
          title: ov.round2ChildNodeTitle,
          badge: ov.round2ChildNodeDoneBadge,
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
      ],
      doneMsg: {
        id: 'r3-overlay-done',
        role: 'coordinator',
        text: ov.round2CoordinatorSummary,
        verifyBanner: ov.round2VerifyBanner,
      },
      patchInboundAckRevoked: {
        msgId: 'r3-inbound-burst',
        ackText: ov.round2AckRevoked,
      },
    };
  }

  if (rule.id === 'concise_and_review') {
    return {
      dispatchNodes: [
        {
          id: 'coord',
          title: { zh: '主控协调器', en: 'Coordinator' },
          badge: { zh: '按新记忆派发', en: 'Dispatching' },
          status: 'running',
          isCoordinator: true,
        },
        {
          id: 'r3-post',
          title: { zh: '对外推广稿', en: 'Launch Post' },
          badge: { zh: '运行中', en: 'Running' },
          memoryTag: true,
          status: 'running',
        },
        {
          id: 'r3-checklist',
          title: { zh: '发布检查清单', en: 'Release Checklist' },
          badge: { zh: '运行中', en: 'Running' },
          memoryTag: true,
          status: 'running',
        },
        {
          id: 'r3-cross-review',
          title: { zh: '跨家族只读复核', en: 'Cross-Family Review' },
          meta: { zh: 'Claude / Codex 异构', en: 'Heterogeneous Model' },
          badge: { zh: '排队复核', en: 'Reviewing' },
          badgeTone: 'info',
          memoryTag: true,
          status: 'running',
        },
      ],
      dispatchMsg: {
        id: 'r3-a-dispatch',
        role: 'coordinator',
        text: {
          zh: '已按新记忆派发起草，并自动加派 1 条跨家族只读复核子会话：',
          en: 'Dispatched drafts per new memory and added a cross-family read-only review track:',
        },
        dispatchChips: [
          { id: 'r3-post', label: { zh: '对外推广稿', en: 'Launch Post' }, status: 'running' },
          {
            id: 'r3-checklist',
            label: { zh: '发布检查清单', en: 'Release Checklist' },
            status: 'running',
          },
          {
            id: 'r3-cross-review',
            label: { zh: '跨家族只读复核', en: 'Cross-Family Review' },
            status: 'running',
          },
        ],
      },
      doneNodes: [
        {
          id: 'coord',
          title: { zh: '主控协调器', en: 'Coordinator' },
          badge: { zh: '已完成', en: 'Done' },
          status: 'done',
          isCoordinator: true,
        },
        {
          id: 'r3-post',
          title: { zh: '对外推广稿', en: 'Launch Post' },
          badge: { zh: '已完成', en: 'Done' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
        {
          id: 'r3-checklist',
          title: { zh: '发布检查清单', en: 'Release Checklist' },
          badge: { zh: '已完成', en: 'Done' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
        {
          id: 'r3-cross-review',
          title: { zh: '跨家族只读复核', en: 'Cross-Family Review' },
          meta: { zh: '0 阻塞缺陷', en: '0 blockers' },
          badge: { zh: '复核通过', en: 'Approved' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
      ],
      doneMsg: {
        id: 'r3-a-done',
        role: 'coordinator',
        text: {
          zh: '已按你的规矩去除了所有表格，直接输出 3 条结论：',
          en: 'Tables removed per your rule — here are the 3 bullet takeaways:',
        },
        verifyBanner: {
          zh: '✓ 已严格遵守你的记忆：无长表格 · 3 点结论 · 已跨家族复核',
          en: '✓ Followed your memory: no long tables · 3 takeaways · cross-family reviewed',
        },
        bullets: [
          {
            zh: '对外推广聚焦「零入侵 + 事项主控 + 手机秒开」，用真活工作台替代功能清单。',
            en: 'Lead launch copy with zero-hijack Matters + instant mobile control instead of feature lists.',
          },
          {
            zh: '发布前检查 10 大插件故障隔离与 18.2 万条缓存命中口径一致，无断链。',
            en: 'Release checklist verified plugin fault isolation and 182k+ cache-hit citations.',
          },
          {
            zh: '跨家族模型只读复核通过（0 阻塞问题），可直接进入发布通道。',
            en: 'Cross-family read-only review passed with 0 blockers — ready to ship.',
          },
        ],
      },
    };
  }

  return {
    dispatchNodes: [
      {
        id: 'coord',
        title: { zh: '主控协调器', en: 'Coordinator' },
        badge: { zh: '护盘派发', en: 'Guarding' },
        status: 'running',
        isCoordinator: true,
      },
      {
        id: 'r3-post-guard',
        title: { zh: '对外推广稿', en: 'Launch Post' },
        badge: { zh: '🛡 已拦截 xhigh → medium', en: '🛡 Blocked xhigh → medium' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'guard',
      },
      {
        id: 'r3-check-guard',
        title: { zh: '发布检查清单', en: 'Release Checklist' },
        badge: { zh: '🛡 已拦截 xhigh → medium', en: '🛡 Blocked xhigh → medium' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'guard',
      },
    ],
    dispatchMsg: {
      id: 'r3-b-dispatch',
      role: 'coordinator',
      text: {
        zh: '已拦截 2 次子任务隐式 xhigh 继承并自动降档到 medium（依据 66,364 条实测：xhigh 2.83× 耗时）：',
        en: 'Intercepted 2 implicit child xhigh inherits and routed to medium (66,364-run data: xhigh costs 2.83× duration):',
      },
      dispatchChips: [
        {
          id: 'r3-post-guard',
          label: { zh: '对外推广稿', en: 'Launch Post' },
          status: 'guard',
          guardText: { zh: '🛡 xhigh → medium', en: '🛡 xhigh → medium' },
        },
        {
          id: 'r3-check-guard',
          label: { zh: '发布检查清单', en: 'Release Checklist' },
          status: 'guard',
          guardText: { zh: '🛡 xhigh → medium', en: '🛡 xhigh → medium' },
        },
      ],
    },
    doneNodes: [
      {
        id: 'coord',
        title: { zh: '主控协调器', en: 'Coordinator' },
        badge: { zh: '省额完成', en: 'Done' },
        status: 'done',
        isCoordinator: true,
      },
      {
        id: 'r3-post-guard',
        title: { zh: '对外推广稿', en: 'Launch Post' },
        badge: { zh: '🛡 medium 完成', en: '🛡 medium done' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'done',
      },
      {
        id: 'r3-check-guard',
        title: { zh: '发布检查清单', en: 'Release Checklist' },
        badge: { zh: '🛡 medium 完成', en: '🛡 medium done' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'done',
      },
    ],
    doneMsg: {
      id: 'r3-b-done',
      role: 'coordinator',
      text: {
        zh: '推广稿与检查清单已全部以 medium 档位高质量完成，并保持周余量 ≤20% 自动护盘策略就绪。',
        en: 'Both launch post and release checklist completed cleanly on medium effort with weekly ≤20% quota guard active.',
      },
      verifyBanner: {
        zh: '✓ 已严格遵守你的记忆：阻断 2 次隐式 xhigh 继承，额度消耗显著下降',
        en: '✓ Followed your memory: blocked 2 implicit xhigh inherits, quota burn reduced',
      },
    },
  };
}
