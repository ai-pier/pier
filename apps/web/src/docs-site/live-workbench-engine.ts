import {
  getLiveMatter,
  type LiveRuleOption,
  type LiveSimMessage,
  type LiveTreeNode,
  type MatterKey,
} from './live-workbench-data.ts';

export function createInitialNodes(matterId: MatterKey = 'matter_a'): LiveTreeNode[] {
  const isB = matterId === 'matter_b';
  return [
    {
      id: 'coord',
      title: isB
        ? { zh: '推广主控协调器', en: 'GTM Coordinator' }
        : { zh: '主控协调器', en: 'Coordinator' },
      badge: { zh: '空闲', en: 'Idle' },
      status: 'idle',
      isCoordinator: true,
    },
  ];
}

function getRound1Tracks(matterId: MatterKey) {
  if (matterId === 'matter_b') {
    return [
      {
        id: 'r1-core',
        title: { zh: '竞品定位对比', en: 'Competitor Compare' },
        meta: { zh: '调研', en: 'Research' },
      },
      {
        id: 'r1-research',
        title: { zh: '核心卖点提炼', en: 'Hero Positioning' },
        meta: { zh: '文档', en: 'Brief' },
      },
      {
        id: 'r1-metrics',
        title: { zh: '实测口径核验', en: 'Metrics Check' },
        meta: { zh: '数据', en: 'Verify' },
      },
    ] as const;
  }
  return [
    {
      id: 'r1-core',
      title: { zh: '流式输出修复', en: 'Streaming Fix' },
      meta: { zh: 'Mac', en: 'Mac' },
    },
    {
      id: 'r1-research',
      title: { zh: '千级并发压测', en: 'Load Benchmark' },
      meta: { zh: 'Linux', en: 'Linux' },
    },
    {
      id: 'r1-metrics',
      title: { zh: '接口契约自检', en: 'Contract Check' },
      meta: { zh: 'Linux', en: 'Linux' },
    },
  ] as const;
}

export function createRound1RunningNodes(
  phase: 'start' | 'dispatch' | 'partial' | 'relay',
  matterId: MatterKey = 'matter_a',
): LiveTreeNode[] {
  const coordTitle =
    matterId === 'matter_b'
      ? { zh: '推广主控协调器', en: 'GTM Coordinator' }
      : { zh: '主控协调器', en: 'Coordinator' };
  if (phase === 'start') {
    return [
      {
        id: 'coord',
        title: coordTitle,
        badge: { zh: '运行中', en: 'Running' },
        status: 'running',
        isCoordinator: true,
      },
    ];
  }
  const coreDone = phase === 'partial' || phase === 'relay';
  const researchDone = phase === 'relay';
  const [t0, t1, t2] = getRound1Tracks(matterId);
  const base: LiveTreeNode[] = [
    {
      id: 'coord',
      title: coordTitle,
      badge:
        phase === 'relay'
          ? { zh: '接力汇总', en: 'Relaying' }
          : { zh: '派发中', en: 'Dispatching' },
      status: 'running',
      isCoordinator: true,
    },
    {
      id: t0.id,
      title: t0.title,
      meta: t0.meta,
      badge: coreDone ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(coreDone ? { badgeTone: 'good' as const } : {}),
      status: coreDone ? 'done' : 'running',
    },
    {
      id: t1.id,
      title: t1.title,
      meta: t1.meta,
      badge: researchDone ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(researchDone ? { badgeTone: 'good' as const } : {}),
      status: researchDone ? 'done' : 'running',
    },
    {
      id: t2.id,
      title: t2.title,
      meta: t2.meta,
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

export function createRound1DoneNodes(matterId: MatterKey = 'matter_a'): LiveTreeNode[] {
  const coordTitle =
    matterId === 'matter_b'
      ? { zh: '推广主控协调器', en: 'GTM Coordinator' }
      : { zh: '主控协调器', en: 'Coordinator' };
  const [t0, t1, t2] = getRound1Tracks(matterId);
  return [
    {
      id: 'coord',
      title: coordTitle,
      badge: { zh: '待命', en: 'Ready' },
      status: 'done',
      isCoordinator: true,
    },
    {
      id: t0.id,
      title: t0.title,
      meta: t0.meta,
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
    {
      id: t1.id,
      title: t1.title,
      meta: t1.meta,
      badge: { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
    {
      id: t2.id,
      title: t2.title,
      meta: t2.meta,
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

export function createRound1DispatchMsg(matterId: MatterKey = 'matter_a'): LiveSimMessage {
  const [t0, t1, t2] = getRound1Tracks(matterId);
  return {
    id: 'r1-dispatch',
    role: 'coordinator',
    text: {
      zh: '已拆为 3 条并发子会话（非阻塞推进，完成后自动接力汇总）：',
      en: 'Dispatched 3 parallel child sessions (non-blocking; receipts auto-relay when done):',
    },
    dispatchChips: [
      { id: t0.id, label: t0.title, status: 'running' },
      { id: t1.id, label: t1.title, status: 'running' },
      { id: t2.id, label: t2.title, status: 'running' },
    ],
  };
}

export const ROUND_1_RELAY_MSG: LiveSimMessage = {
  id: 'r1-relay',
  role: 'event',
  text: {
    zh: '收到 3 条子会话精简回执 → 主控自动唤醒并派发汇总定稿',
    en: 'Received 3 compact receipts → coordinator auto-woke and dispatched Final Summary',
  },
};

export function createRound1DoneMsg(matterId: MatterKey = 'matter_a'): LiveSimMessage {
  const matter = getLiveMatter(matterId);
  return {
    id: 'r1-done',
    role: 'coordinator',
    text: {
      zh: '第 1 轮汇总完成（常规详尽表格 + 默认档位）。点击下方卡片可预览报告：',
      en: 'Round 1 finished (standard table + default effort). Click below to preview the report:',
    },
    verboseTable: matter.round1Table,
    artifactLabel: matter.pdfArtifact.fileName,
  };
}

export function createRound1DoneMessages(matterId: MatterKey = 'matter_a'): LiveSimMessage[] {
  const matter = getLiveMatter(matterId);
  const dispatch = createRound1DispatchMsg(matterId);
  return [
    { id: 'r1-user', role: 'user', text: matter.round1Prompt },
    {
      ...dispatch,
      dispatchChips: dispatch.dispatchChips?.map((c) => ({ ...c, status: 'done' })),
    },
    ROUND_1_RELAY_MSG,
    createRound1DoneMsg(matterId),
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

export function buildRound2Plan(
  rule: LiveRuleOption,
  matterId: MatterKey = 'matter_a',
): Round2BranchPlan {
  const coordTitle =
    matterId === 'matter_b'
      ? { zh: '推广主控协调器', en: 'GTM Coordinator' }
      : { zh: '主控协调器', en: 'Coordinator' };

  if (rule.kind === 'overlay') {
    const ov = rule.overlayRule;
    return {
      dispatchNodes: [
        {
          id: 'coord',
          title: coordTitle,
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
          title: coordTitle,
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
    const isB = matterId === 'matter_b';
    return {
      dispatchNodes: [
        {
          id: 'coord',
          title: coordTitle,
          badge: { zh: '按新记忆派发', en: 'Dispatching' },
          status: 'running',
          isCoordinator: true,
        },
        {
          id: 'r3-post',
          title: isB
            ? { zh: '对外推广定稿', en: 'Launch Copy' }
            : { zh: '发布说明起草', en: 'Release Notes' },
          badge: { zh: '运行中', en: 'Running' },
          memoryTag: true,
          status: 'running',
        },
        {
          id: 'r3-checklist',
          title: { zh: '上线检查清单', en: 'Launch Checklist' },
          badge: { zh: '运行中', en: 'Running' },
          memoryTag: true,
          status: 'running',
        },
        {
          id: 'r3-cross-review',
          title: { zh: '跨家族只读复核', en: 'Cross-Family Review' },
          meta: { zh: '异构模型', en: 'Cross-Model' },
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
          zh: '已按本事项新记忆派发起草，并自动加派 1 条跨家族只读复核子会话：',
          en: 'Dispatched drafts per this Matter’s new memory and added a cross-family read-only review track:',
        },
        dispatchChips: [
          {
            id: 'r3-post',
            label: isB
              ? { zh: '对外推广定稿', en: 'Launch Copy' }
              : { zh: '发布说明起草', en: 'Release Notes' },
            status: 'running',
          },
          {
            id: 'r3-checklist',
            label: { zh: '上线检查清单', en: 'Launch Checklist' },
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
          title: coordTitle,
          badge: { zh: '已完成', en: 'Done' },
          status: 'done',
          isCoordinator: true,
        },
        {
          id: 'r3-post',
          title: isB
            ? { zh: '对外推广定稿', en: 'Launch Copy' }
            : { zh: '发布说明起草', en: 'Release Notes' },
          badge: { zh: '已完成', en: 'Done' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
        {
          id: 'r3-checklist',
          title: { zh: '上线检查清单', en: 'Launch Checklist' },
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
          zh: '✓ 已严格遵守本事项记忆：无长表格 · 3 点结论 · 已跨家族复核',
          en: '✓ Followed this Matter’s memory: no long tables · 3 takeaways · cross-family reviewed',
        },
        bullets: isB
          ? [
              {
                zh: '推广主线聚焦「零入侵直连 + 多事项独立记忆 + 手机随时指挥」，零技术黑话。',
                en: 'Launch story highlights zero-hijack native sessions, isolated Matter memory, and mobile control.',
              },
              {
                zh: '全篇仅引用可复核的一手公开数据，产物直出 .pdf 一页报告。',
                en: 'Every metric cites verified first-hand numbers and exports directly as a .pdf one-pager.',
              },
              {
                zh: '跨家族模型只读复核通过（0 阻塞问题），可直接对外发布。',
                en: 'Cross-family read-only review passed with 0 blockers — ready to publish.',
              },
            ]
          : [
              {
                zh: '星海网关 v2.0 已按块即时输出，P99 延迟稳定 42ms、弱网零丢帧。',
                en: 'Starlight Gateway v2.0 flushes per chunk cleanly at P99 42ms with zero dropped frames.',
              },
              {
                zh: '上线检查清单已覆盖串行单测、缓存命中基准与跨设备回滚预案。',
                en: 'Launch checklist verified serial tests, cache-hit baseline, and rollback readiness.',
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
        title: coordTitle,
        badge: { zh: '护盘派发', en: 'Guarding' },
        status: 'running',
        isCoordinator: true,
      },
      {
        id: 'r3-post-guard',
        title: { zh: '发布说明起草', en: 'Release Notes' },
        badge: { zh: '🛡 已拦截 xhigh → medium', en: '🛡 Blocked xhigh → medium' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'guard',
      },
      {
        id: 'r3-check-guard',
        title: { zh: '上线检查清单', en: 'Launch Checklist' },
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
          label: { zh: '发布说明起草', en: 'Release Notes' },
          status: 'guard',
          guardText: { zh: '🛡 xhigh → medium', en: '🛡 xhigh → medium' },
        },
        {
          id: 'r3-check-guard',
          label: { zh: '上线检查清单', en: 'Launch Checklist' },
          status: 'guard',
          guardText: { zh: '🛡 xhigh → medium', en: '🛡 xhigh → medium' },
        },
      ],
    },
    doneNodes: [
      {
        id: 'coord',
        title: coordTitle,
        badge: { zh: '省额完成', en: 'Done' },
        status: 'done',
        isCoordinator: true,
      },
      {
        id: 'r3-post-guard',
        title: { zh: '发布说明起草', en: 'Release Notes' },
        badge: { zh: '🛡 medium 完成', en: '🛡 medium done' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'done',
      },
      {
        id: 'r3-check-guard',
        title: { zh: '上线检查清单', en: 'Launch Checklist' },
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
        zh: '发布说明与检查清单已全部以 medium 档位高质量完成，并保持周余量 ≤20% 自动护盘策略就绪。',
        en: 'Both release notes and launch checklist completed cleanly on medium effort with weekly ≤20% quota guard active.',
      },
      verifyBanner: {
        zh: '✓ 已严格遵守本事项记忆：阻断 2 次隐式 xhigh 继承，额度消耗显著下降',
        en: '✓ Followed this Matter’s memory: blocked 2 implicit xhigh inherits, quota burn reduced',
      },
    },
  };
}
