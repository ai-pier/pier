import {
  getLiveMatter,
  STAGE1_PROMPT,
  STAGE1_THREAD_TITLE,
  STAGE2_UPGRADE_PROMPT,
  type BuiltinRuleOption,
  type LiveSimMessage,
  type LiveTreeNode,
} from './live-workbench-data.ts';

/* ---------------- Stage 1: Plain Native Single Thread ---------------- */

export function createStage1Nodes(status: 'idle' | 'running' | 'done'): LiveTreeNode[] {
  return [
    {
      id: 'native-single',
      title: STAGE1_THREAD_TITLE,
      meta: { zh: '原生直连', en: 'Native' },
      badge:
        status === 'running'
          ? { zh: '回复中', en: 'Replying' }
          : status === 'done'
            ? { zh: '已回复', en: 'Replied' }
            : { zh: '就绪', en: 'Ready' },
      ...(status === 'done' ? { badgeTone: 'good' as const } : {}),
      status,
    },
  ];
}

export function createStage1UserMsg(): LiveSimMessage {
  return {
    id: 's1-user',
    role: 'user',
    text: STAGE1_PROMPT,
  };
}

export function createStage1ReplyMsg(): LiveSimMessage {
  return {
    id: 's1-reply',
    role: 'assistant',
    senderLabel: { zh: 'Codex · 原生会话', en: 'Codex · Native Thread' },
    text: {
      zh: '定位思路很清晰：订单回调写入在 stream-writer.ts 里默认等 64KB 帧缓冲攒满才 flush，小包高峰或弱网下就会把 P99 拉抖。建议先查两处：① 改为按块即时 flush；② 核对上游连接池超时与回归用例。',
      en: 'Clear lead in stream-writer.ts: the writer waits for a 64KB frame buffer before flushing, causing P99 spikes on small callback bursts. Check two spots first: 1) switch to immediate per-chunk flush; 2) verify upstream pool timeouts and add regression tests.',
    },
    reassureStrip: {
      zh: '✓ 与原版 Codex 体验完全一致 · 独立会话 0 注入 · 关掉网页照常回原终端接着聊',
      en: '✓ Identical to native Codex · 0 prompt injection · close the web UI and continue in your terminal anytime',
    },
  };
}

/* ---------------- Stage 2: In-Place Upgrade to Matter 1 + Live Memory ---------------- */

const MATTER_A_TRACKS = [
  {
    id: 's2-fix',
    title: { zh: '改代码 · 按块 flush', en: 'Fix · Per-Chunk Flush' },
    meta: { zh: 'Mac', en: 'Mac' },
  },
  {
    id: 's2-test',
    title: { zh: '补流式回归单测', en: 'Add Regression Tests' },
    meta: { zh: 'Mac', en: 'Mac' },
  },
  {
    id: 's2-bench',
    title: { zh: '跑 P99 延迟压测', en: 'Run P99 Load Check' },
    meta: { zh: 'Mac', en: 'Mac' },
  },
] as const;

export function createStage2Nodes(
  phase: 'start' | 'dispatch' | 'partial' | 'relay' | 'done',
): LiveTreeNode[] {
  const coordTitle = { zh: '主控 · 星海网关', en: 'Lead · Starlight' };
  if (phase === 'start') {
    return [
      {
        id: 'coord',
        title: coordTitle,
        badge: { zh: '升格主控', en: 'Upgrading' },
        status: 'running',
        isCoordinator: true,
      },
    ];
  }
  const t0Done = phase === 'partial' || phase === 'relay' || phase === 'done';
  const t1Done = phase === 'relay' || phase === 'done';
  const [t0, t1, t2] = MATTER_A_TRACKS;
  const nodes: LiveTreeNode[] = [
    {
      id: 'coord',
      title: coordTitle,
      badge:
        phase === 'done'
          ? { zh: '待命', en: 'Ready' }
          : phase === 'relay'
            ? { zh: '接力汇总', en: 'Relaying' }
            : { zh: '并行派活', en: 'Dispatching' },
      status: phase === 'done' ? 'done' : 'running',
      isCoordinator: true,
    },
    {
      id: t0.id,
      title: t0.title,
      meta: t0.meta,
      badge: t0Done ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(t0Done ? { badgeTone: 'good' as const } : {}),
      status: t0Done ? 'done' : 'running',
    },
    {
      id: t1.id,
      title: t1.title,
      meta: t1.meta,
      badge: t1Done ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(t1Done ? { badgeTone: 'good' as const } : {}),
      status: t1Done ? 'done' : 'running',
    },
    {
      id: t2.id,
      title: t2.title,
      meta: t2.meta,
      badge: t0Done ? { zh: '已完成', en: 'Done' } : { zh: '运行中', en: 'Running' },
      ...(t0Done ? { badgeTone: 'good' as const } : {}),
      status: t0Done ? 'done' : 'running',
    },
  ];
  if (phase === 'relay' || phase === 'done') {
    nodes.push({
      id: 's2-summary',
      title: { zh: '汇总实测结果', en: 'Compile Summary' },
      badge: phase === 'done' ? { zh: '已完成', en: 'Done' } : { zh: '接力中', en: 'Relaying' },
      badgeTone: phase === 'done' ? 'good' : 'info',
      status: phase === 'done' ? 'done' : 'running',
    });
  }
  return nodes;
}

export function createStage2UpgradeEvent(): LiveSimMessage {
  return {
    id: 's2-upgrade-event',
    role: 'event',
    text: {
      zh: '原会话已原地升格为「星海网关优化」事项主控 · 已启用本事项专属共享记忆',
      en: 'Upgraded in place to "Starlight Gateway" Matter Lead · Matter Shared Memory active',
    },
  };
}

export function createStage2DispatchMsg(allDone = false): LiveSimMessage {
  const status = allDone ? 'done' : 'running';
  return {
    id: 's2-dispatch',
    role: 'coordinator',
    text: {
      zh: '好，我来当主控，按刚才的思路同时拆出 3 条并行子会话（不用切窗口，做完自动汇总给你）：',
      en: "On it — I'll lead this Matter and split 3 parallel child sessions (no tab-switching; receipts auto-relay):",
    },
    dispatchChips: MATTER_A_TRACKS.map((t) => ({
      id: t.id,
      label: t.title,
      status,
    })),
  };
}

export const STAGE2_RELAY_EVENT: LiveSimMessage = {
  id: 's2-relay',
  role: 'event',
  text: {
    zh: '收到 3 条子会话进展回执 → 主控自动接力汇总',
    en: 'Received 3 child session receipts → Lead auto-compiled results',
  },
};

export function createStage2DoneMsg(): LiveSimMessage {
  const matterA = getLiveMatter('matter_a');
  return {
    id: 's2-done',
    role: 'coordinator',
    text: {
      zh: '初版结果出来啦，订单回调 P99 从 188ms 降到 42ms（当前默认用了常规表格和继承档位）：',
      en: 'First pass done — order callback P99 dropped from 188ms to 42ms (default table & inherited effort):',
    },
    verboseTable: matterA.round1Table,
  };
}

export function createStage2CompletedMessages(): LiveSimMessage[] {
  return [
    createStage1UserMsg(),
    createStage1ReplyMsg(),
    { id: 's2-user', role: 'user', text: STAGE2_UPGRADE_PROMPT },
    createStage2UpgradeEvent(),
    createStage2DispatchMsg(true),
    STAGE2_RELAY_EVENT,
    createStage2DoneMsg(),
  ];
}

export interface RuleRoundPlan {
  readonly dispatchNodes: LiveTreeNode[];
  readonly dispatchMsg: LiveSimMessage;
  readonly doneNodes: LiveTreeNode[];
  readonly doneMsg: LiveSimMessage;
}

export function buildStage2RulePlan(rule: BuiltinRuleOption): RuleRoundPlan {
  const coordTitle = { zh: '主控 · 星海网关', en: 'Lead · Starlight' };

  if (rule.id === 'concise_and_review') {
    return {
      dispatchNodes: [
        {
          id: 'coord',
          title: coordTitle,
          badge: { zh: '按新记忆派发', en: 'Applying Rule' },
          status: 'running',
          isCoordinator: true,
        },
        {
          id: 's2r-summary',
          title: { zh: '整理 3 点发布结论', en: 'Draft 3-Bullet Brief' },
          badge: { zh: '运行中', en: 'Running' },
          memoryTag: true,
          status: 'running',
        },
        {
          id: 's2r-cross-review',
          title: { zh: '跨模型只读复查', en: 'Cross-Model Review' },
          meta: { zh: '异构模型', en: '2nd Model' },
          badge: { zh: '复查核心代码', en: 'Reviewing' },
          badgeTone: 'info',
          memoryTag: true,
          status: 'running',
        },
      ],
      dispatchMsg: {
        id: 's2r-a-dispatch',
        role: 'coordinator',
        text: {
          zh: '已按刚写进记忆的新规矩派发：去掉长表格，并自动拉另一模型复查核心代码：',
          en: 'Running with your new memory rule: skipping long tables and pulling a second model to review core changes:',
        },
        dispatchChips: [
          {
            id: 's2r-summary',
            label: { zh: '整理 3 点发布结论', en: 'Draft 3-Bullet Brief' },
            status: 'running',
          },
          {
            id: 's2r-cross-review',
            label: { zh: '跨模型只读复查', en: 'Cross-Model Review' },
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
          id: 's2r-summary',
          title: { zh: '整理 3 点发布结论', en: 'Draft 3-Bullet Brief' },
          badge: { zh: '已完成', en: 'Done' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
        {
          id: 's2r-cross-review',
          title: { zh: '跨模型只读复查', en: 'Cross-Model Review' },
          meta: { zh: '0 阻塞缺陷', en: '0 blockers' },
          badge: { zh: '复查通过', en: 'Approved' },
          badgeTone: 'good',
          memoryTag: true,
          status: 'done',
        },
      ],
      doneMsg: {
        id: 's2r-a-done',
        role: 'coordinator',
        text: {
          zh: '按你的新规矩去掉了长表格，直接给 3 点结论：',
          en: 'Skipped tables per your new rule — here are the 3 takeaways:',
        },
        verifyBanner: {
          zh: '✓ 已按新记忆执行：无长表格 · 3 点结论 · 已完成跨模型只读复查',
          en: '✓ Followed new memory: no tables · 3 takeaways · cross-model reviewed',
        },
        bullets: [
          {
            zh: 'stream-writer.ts 已改为按块即时 flush，订单回调 P99 稳在 42ms、弱网零丢帧。',
            en: 'stream-writer.ts now flushes per chunk; order callback P99 holds at 42ms with zero drops.',
          },
          {
            zh: '18 条流式回归单测全绿，原生 ~/.codex 历史记录零侵入。',
            en: 'All 18 streaming regression tests pass with zero mutation to native ~/.codex history.',
          },
          {
            zh: '异构模型只读复查已通过（0 阻塞问题），可以准备发布。',
            en: 'Cross-model read-only review passed with 0 blockers — ready to ship.',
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
        badge: { zh: '省额派发', en: 'Guarding' },
        status: 'running',
        isCoordinator: true,
      },
      {
        id: 's2r-notes-guard',
        title: { zh: '起草发布说明', en: 'Draft Release Notes' },
        badge: { zh: '🛡 已拦截 xhigh → medium', en: '🛡 Blocked xhigh → medium' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'guard',
      },
      {
        id: 's2r-check-guard',
        title: { zh: '整理上线检查清单', en: 'Launch Checklist' },
        badge: { zh: '🛡 已拦截 xhigh → medium', en: '🛡 Blocked xhigh → medium' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'guard',
      },
    ],
    dispatchMsg: {
      id: 's2r-b-dispatch',
      role: 'coordinator',
      text: {
        zh: '已按新记忆拦截 2 次普通子任务继承 xhigh，全部自动降档到 medium 省额度：',
        en: 'Intercepted 2 routine child xhigh inherits per your memory rule and downshifted both to medium:',
      },
      dispatchChips: [
        {
          id: 's2r-notes-guard',
          label: { zh: '起草发布说明', en: 'Draft Release Notes' },
          status: 'guard',
          guardText: { zh: '🛡 xhigh → medium', en: '🛡 xhigh → medium' },
        },
        {
          id: 's2r-check-guard',
          label: { zh: '整理上线检查清单', en: 'Launch Checklist' },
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
        id: 's2r-notes-guard',
        title: { zh: '起草发布说明', en: 'Draft Release Notes' },
        badge: { zh: '🛡 medium 完成', en: '🛡 medium done' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'done',
      },
      {
        id: 's2r-check-guard',
        title: { zh: '整理上线检查清单', en: 'Launch Checklist' },
        badge: { zh: '🛡 medium 完成', en: '🛡 medium done' },
        badgeTone: 'guard',
        memoryTag: true,
        status: 'done',
      },
    ],
    doneMsg: {
      id: 's2r-b-done',
      role: 'coordinator',
      text: {
        zh: '发布说明与检查清单均以 medium 档位高质量完成，没烧多余的 xhigh 额度。',
        en: 'Both release notes and launch checklist finished cleanly on medium effort with zero wasted xhigh quota.',
      },
      verifyBanner: {
        zh: '✓ 已按新记忆执行：拦截 2 次子任务 xhigh 继承 → medium 省额度',
        en: '✓ Followed new memory: intercepted 2 child xhigh inherits → medium',
      },
    },
  };
}
