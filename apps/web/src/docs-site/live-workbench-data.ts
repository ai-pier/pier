import type { IconName } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type {
  DocsOverlayManifest,
  OverlayLiveWorkbenchRule,
  OverlayMatterScope,
  TrustCardId,
} from './docs-overlay-sanitize.ts';

export type Localized = Record<UiLocale, string>;
export type MatterKey = OverlayMatterScope;

export type BuiltinRuleChoice = 'concise_and_review' | 'save_quota_no_xhigh';
export type LiveRuleChoice = BuiltinRuleChoice | string;

export type LiveSimStage =
  | 'ready_round_1'
  | 'running_round_1'
  | 'done_round_1'
  | 'memory_saved'
  | 'running_round_2'
  | 'done_round_2';

export type LiveNodeStatus = 'idle' | 'running' | 'done' | 'guard';

export interface LiveTreeNode {
  readonly id: string;
  readonly title: Localized;
  readonly meta?: Localized;
  readonly badge?: Localized;
  readonly badgeTone?: 'good' | 'guard' | 'info' | 'warn';
  readonly memoryTag?: boolean;
  readonly status: LiveNodeStatus;
  readonly isCoordinator?: boolean;
}

export interface LiveMemoryItem {
  readonly id: string;
  readonly tag: Localized;
  readonly title: Localized;
  readonly detail: Localized;
  readonly isNew?: boolean;
}

export interface LiveSimMessage {
  readonly id: string;
  readonly role: 'user' | 'coordinator' | 'event' | 'inbound';
  readonly text: Localized;
  readonly badges?: ReadonlyArray<{
    readonly zh: string;
    readonly en: string;
    readonly tone?: 'good' | 'guard' | 'info';
  }>;
  readonly dispatchChips?: ReadonlyArray<{
    readonly id: string;
    readonly label: Localized;
    readonly status: LiveNodeStatus;
    readonly guardText?: Localized;
  }>;
  readonly verboseTable?: ReadonlyArray<{
    readonly track: Localized;
    readonly status: Localized;
    readonly effort: Localized;
  }>;
  readonly bullets?: ReadonlyArray<Localized>;
  readonly verifyBanner?: Localized;
  readonly artifactLabel?: string;
  readonly inboundMeta?: Localized;
  readonly inboundAckState?: 'attached' | 'revoked';
  readonly inboundAckText?: Localized;
}

export interface BuiltinRuleOption {
  readonly kind: 'builtin';
  readonly id: BuiltinRuleChoice;
  readonly chipLabel: Localized;
  readonly chipHint?: Localized;
  readonly userPrompt: Localized;
  readonly coordinatorAck: Localized;
  readonly memoryTitle: Localized;
  readonly memoryDetail: Localized;
  readonly round2Prompt: Localized;
}

export interface OverlayRuleOption {
  readonly kind: 'overlay';
  readonly id: string;
  readonly targetMatterId?: MatterKey;
  readonly chipLabel: Localized;
  readonly chipHint?: Localized;
  readonly userPrompt: Localized;
  readonly coordinatorAck: Localized;
  readonly memoryTitle: Localized;
  readonly memoryDetail: Localized;
  readonly round2Prompt: Localized;
  readonly overlayRule: OverlayLiveWorkbenchRule;
}

export type LiveRuleOption = BuiltinRuleOption | OverlayRuleOption;

export interface LiveMatterSpec {
  readonly id: MatterKey;
  readonly title: Localized;
  readonly shortTitle: Localized;
  readonly demoLeadSessionId: string;
  readonly round1Prompt: Localized;
  readonly initialMemories: readonly LiveMemoryItem[];
  readonly round1Table: ReadonlyArray<{
    readonly track: Localized;
    readonly status: Localized;
    readonly effort: Localized;
  }>;
  readonly pdfArtifact: {
    readonly fileName: string;
    readonly title: Localized;
    readonly sections: ReadonlyArray<{ readonly heading: Localized; readonly body: Localized }>;
  };
  readonly defaultRuleOrder: readonly BuiltinRuleChoice[];
}

export const LIVE_MATTERS: readonly LiveMatterSpec[] = [
  {
    id: 'matter_a',
    title: { zh: '星海网关 · v2.0 迭代', en: 'Starlight Gateway v2.0' },
    shortTitle: { zh: '星海网关 v2.0', en: 'Starlight v2.0' },
    demoLeadSessionId: 'demo-matter-a-lead',
    round1Prompt: {
      zh: '并行推进星海网关 v2.0 迭代：Mac 做流式输出修复、Linux 跑千级并发压测、再拉一条代码自检，最后自动汇总成一页报告。',
      en: 'Run Starlight Gateway v2.0 in parallel: fix streaming flush on Mac, run load tests on Linux, verify contracts, then auto-compile a one-pager.',
    },
    initialMemories: [
      {
        id: 'mem-a-spec',
        tag: { zh: '规范', en: 'Spec' },
        title: { zh: '独立 worktree · 串行单测', en: 'Isolated worktree · serial tests' },
        detail: {
          zh: '复杂改动定稿前执行跨模型复核',
          en: 'Run cross-model review before finalizing major changes',
        },
      },
      {
        id: 'mem-a-bench',
        tag: { zh: '基准', en: 'Bench' },
        title: { zh: 'P99 42ms · 缓存读命中 95.1%–96.7%', en: 'P99 42ms · Cache hit 95.1%–96.7%' },
        detail: {
          zh: '流式按块即时输出，弱网零丢帧',
          en: 'Per-chunk streaming flush with zero dropped frames',
        },
      },
    ],
    round1Table: [
      {
        track: { zh: '流式修复（Mac）', en: 'Stream Fix (Mac)' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
      {
        track: { zh: '千级压测（Linux）', en: 'Load Test (Linux)' },
        status: { zh: '已完成 · P99 42ms', en: 'Done · P99 42ms' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
      {
        track: { zh: '契约自检（Linux）', en: 'Contract Check (Linux)' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
    ],
    pdfArtifact: {
      fileName: 'starlight-v2-report.pdf',
      title: {
        zh: '星海网关 v2.0 并发交付与实测一页报告',
        en: 'Starlight Gateway v2.0 Delivery & Telemetry One-Pager',
      },
      sections: [
        {
          heading: { zh: '1. 跨设备并发交付', en: '1. Cross-Device Parallel Delivery' },
          body: {
            zh: 'Mac 流式修复、Linux 千级压测与契约自检自动回传精简结论，全程 0 次手动切窗口。',
            en: 'Mac streaming fix, Linux load test, and contract verification returned compact receipts with 0 manual tab hops.',
          },
        },
        {
          heading: { zh: '2. 一手实测基准', en: '2. Verified Telemetry' },
          body: {
            zh: 'P99 响应 42ms；182,196 条本机调用缓存读命中 95.1%–96.7%；空载 CPU 稳态个位数。',
            en: 'P99 latency 42ms; prompt-cache read hit 95.1%–96.7% across 182,196 local calls; single-digit idle CPU.',
          },
        },
      ],
    },
    defaultRuleOrder: ['concise_and_review', 'save_quota_no_xhigh'],
  },
  {
    id: 'matter_b',
    title: { zh: 'Q1 竞品调研与发布推广', en: 'Q1 Research & Launch GTM' },
    shortTitle: { zh: 'Q1 竞品与推广', en: 'Q1 Research GTM' },
    demoLeadSessionId: 'demo-matter-b-lead',
    round1Prompt: {
      zh: '并行推进 Q1 竞品调研与发布推广：拆三条线整理竞品定位、提炼核心卖点、自动汇总成一页 .pdf 发布报告。',
      en: 'Run Q1 Research & Launch GTM in parallel: compare competitors, distill core positioning, and auto-compile a one-page .pdf launch brief.',
    },
    initialMemories: [
      {
        id: 'mem-b-guard',
        tag: { zh: '红线', en: 'Guard' },
        title: { zh: '纯对外脱敏 · 零代码黑话', en: 'Public-safe copy · zero jargon' },
        detail: {
          zh: '仅引用一手可核验的公开实测数据',
          en: 'Cite only verified first-hand public metrics',
        },
      },
      {
        id: 'mem-b-style',
        tag: { zh: '风格', en: 'Style' },
        title: { zh: '结论先行 · 产物直出 .pdf 报告', en: 'Takeaways first · direct .pdf report' },
        detail: {
          zh: '面向产品与管理层，直击核心价值',
          en: 'Written for product & leadership clarity',
        },
      },
    ],
    round1Table: [
      {
        track: { zh: '三家竞品定位对比', en: 'Competitor Positioning' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
      {
        track: { zh: '首屏卖点与案例提炼', en: 'Hero Copy & Stories' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
      {
        track: { zh: '实测数据口径核验', en: 'Telemetry Verification' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
      },
    ],
    pdfArtifact: {
      fileName: 'q1-launch-gtm.pdf',
      title: {
        zh: 'Q1 竞品调研与发布推广一页报告',
        en: 'Q1 Competitor Research & Launch GTM One-Pager',
      },
      sections: [
        {
          heading: { zh: '1. 核心差异定位', en: '1. Core Differentiation' },
          body: {
            zh: '聚焦「零入侵直连原生 + 多事项隔离记忆 + 手机随时指挥」，全篇无工程黑话。',
            en: 'Focuses on zero-hijack native sessions, isolated Matter memory, and instant mobile control — zero jargon.',
          },
        },
        {
          heading: { zh: '2. 公开实测背书', en: '2. Verified Proof Points' },
          body: {
            zh: '移动端首屏 JS 降幅 54.5%；18.2 万条本机调用缓存命中 95.1%–96.7%；随时无损切回原终端。',
            en: 'Mobile sync JS -54.5%; 95.1%–96.7% cache hit across 182k+ local calls; switch back to native CLI anytime.',
          },
        },
      ],
    },
    defaultRuleOrder: ['concise_and_review', 'save_quota_no_xhigh'],
  },
];

export function getLiveMatter(id: MatterKey): LiveMatterSpec {
  return LIVE_MATTERS.find((m) => m.id === id) ?? LIVE_MATTERS[0];
}

export const ROUND_1_PROMPT: Localized = LIVE_MATTERS[0].round1Prompt;
export const BASELINE_MEMORY: LiveMemoryItem = LIVE_MATTERS[0].initialMemories[0];
export const PDF_ARTIFACT_PREVIEW = LIVE_MATTERS[0].pdfArtifact;

export const BUILTIN_RULE_OPTIONS: readonly BuiltinRuleOption[] = [
  {
    kind: 'builtin',
    id: 'concise_and_review',
    chipLabel: {
      zh: '以后别用长表格，3点结论 + 跨家族复核',
      en: 'No long tables · 3 bullets + cross-review',
    },
    chipHint: { zh: '风格 + 复核', en: 'Style + Review' },
    userPrompt: {
      zh: '记住：以后所有方案不要再用冗长表格，一律改用 3 点结论先行；而且定稿前必须拉另一个模型家族做交叉复核。',
      en: 'Remember: no long tables from now on — always lead with 3 bullet takeaways, and run a cross-family review before finalizing.',
    },
    coordinatorAck: {
      zh: '已记住，已写入当前事项的专属共享记忆（不影响其他事项），后续派发自动生效。',
      en: 'Saved exclusively to this Matter’s shared memory (other Matters stay untouched) and active for upcoming dispatches.',
    },
    memoryTitle: {
      zh: '禁长表格 · 3点结论 + 跨家族复核',
      en: 'No long tables · 3 bullets + cross-review',
    },
    memoryDetail: {
      zh: '定稿前自动拉异构模型家族做只读把关',
      en: 'Auto-dispatch a different model family for read-only review',
    },
    round2Prompt: {
      zh: '好，按刚定好的规矩，再并发起草一版对外发布说明与上线检查清单。',
      en: 'Great — following the new rule, draft the release note and launch checklist in parallel.',
    },
  },
  {
    kind: 'builtin',
    id: 'save_quota_no_xhigh',
    chipLabel: {
      zh: '子任务别继承 xhigh，智能降档省额',
      en: 'Block child xhigh · smart quota guard',
    },
    chipHint: { zh: '省额护盘', en: 'Quota Guard' },
    userPrompt: {
      zh: '记住：以后常规子任务不要再继承主控的 xhigh 烧额度，全部自动降档到 medium/high，周余量低时自动护盘。',
      en: 'Remember: stop child tasks from inheriting parent xhigh effort — route routine tracks to medium/high and guard weekly quota.',
    },
    coordinatorAck: {
      zh: '已记住，已写入当前事项的专属共享记忆并开启子任务智能降档护盘（其他事项不受影响）。',
      en: 'Saved to this Matter’s shared memory with child effort guard enabled (isolated from other Matters).',
    },
    memoryTitle: {
      zh: '阻断子任务 xhigh · 智能降档省额',
      en: 'Block child xhigh · smart quota guard',
    },
    memoryDetail: {
      zh: '66,364 条实测：xhigh 耗 2.83× 时长 / 6.4× 推理量',
      en: '66,364 runs: xhigh costs 2.83× duration & 6.4× reasoning',
    },
    round2Prompt: {
      zh: '好，按刚定好的规矩，再并发起草一版对外发布说明与上线检查清单。',
      en: 'Great — following the new rule, draft the release note and launch checklist in parallel.',
    },
  },
];

export function resolveLiveRuleOptions(
  overlay: DocsOverlayManifest | null,
  matterId: MatterKey = 'matter_a',
): readonly LiveRuleOption[] {
  const matter = getLiveMatter(matterId);
  const orderedBuiltins = matter.defaultRuleOrder
    .map((id) => BUILTIN_RULE_OPTIONS.find((opt) => opt.id === id))
    .filter((opt): opt is BuiltinRuleOption => Boolean(opt));
  const extra = (overlay?.liveWorkbenchOverlay?.extraRules ?? []).filter(
    (rule) => !rule.targetMatterId || rule.targetMatterId === matterId,
  );
  if (extra.length === 0) return orderedBuiltins;
  const mapped: OverlayRuleOption[] = extra.map((rule) => ({
    kind: 'overlay',
    id: rule.id,
    ...(rule.targetMatterId ? { targetMatterId: rule.targetMatterId } : {}),
    chipLabel: rule.chipLabel,
    ...(rule.chipHint ? { chipHint: rule.chipHint } : {}),
    userPrompt: rule.userPrompt,
    coordinatorAck: rule.coordinatorAck,
    memoryTitle: rule.memoryTitle,
    memoryDetail: rule.memoryDetail,
    round2Prompt: rule.round2Prompt,
    overlayRule: rule,
  }));
  return [...orderedBuiltins, ...mapped];
}

export interface VerifiedMetricItem {
  readonly id: string;
  readonly label: Localized;
  readonly value: Localized;
  readonly evidence: Localized;
}

export const VERIFIED_METRICS: readonly VerifiedMetricItem[] = [
  {
    id: 'tab-hops',
    label: { zh: '切窗口', en: 'Tab Hops' },
    value: { zh: '12→0', en: '12→0' },
    evidence: {
      zh: '主控并发派活并自动接收回调接力汇总，不再在终端与聊天框之间当人肉路由器。',
      en: 'Coordinator dispatches parallel tracks and auto-relays receipts — zero manual tab switching.',
    },
  },
  {
    id: 'mobile-js',
    label: { zh: '首屏 JS', en: 'Mobile JS' },
    value: { zh: '-54.5%', en: '-54.5%' },
    evidence: {
      zh: '生产构建实测：移动端同步 JS 1,278.3 KB → 581.9 KB，配 2 KB 亮暗零闪白骨架。',
      en: 'Production build: mobile sync JS reduced from 1,278.3 KB to 581.9 KB with a 2 KB zero-flash shell.',
    },
  },
  {
    id: 'cache-hit',
    label: { zh: '缓存命中', en: 'Cache Hit' },
    value: { zh: '95.1%–96.7%', en: '95.1%–96.7%' },
    evidence: {
      zh: '182,196 条本机调用实证：普通独立会话 0 提示词注入，原生 Prompt Cache 不受损。',
      en: 'Measured across 182,196 local calls: zero prompt injection keeps native prompt caches intact.',
    },
  },
  {
    id: 'idle-cpu',
    label: { zh: '空载 CPU', en: 'Idle CPU' },
    value: { zh: '个位数', en: '<10%' },
    evidence: {
      zh: '采集节点空载稳态：Broker CPU 从 ~90–100% 降至个位数，Hub 0 丢事件。',
      en: 'Node broker idle CPU dropped from ~90–100% to single digits with 0 dropped Hub events.',
    },
  },
];

export interface TrustCardItem {
  readonly id: TrustCardId;
  readonly icon: IconName;
  readonly title: Localized;
  readonly body: Localized;
}

export const TRUST_CARDS: readonly TrustCardItem[] = [
  {
    id: 'native_switch',
    icon: 'restore',
    title: {
      zh: '用了 Pier，照样直接回原生用',
      en: 'Use Pier, Switch Back Anytime',
    },
    body: {
      zh: '绝不篡改或隔离 ~/.codex / ~/.claude 等原生目录；在 Pier 里聊完，关掉网页回到原生终端或客户端无缝接着聊，历史记录一条不丢。',
      en: 'Never mutates or isolates ~/.codex or ~/.claude; close Pier and continue the exact same session in your native CLI or app.',
    },
  },
  {
    id: 'zero_hijack',
    icon: 'shield',
    title: {
      zh: '不过多入侵，不伤原生智力与缓存',
      en: 'Zero Prompt Hijacking',
    },
    body: {
      zh: '普通独立会话与纯归类会话 0 提示词注入，仅事项协作按需拉取共享记忆；18.2 万条实测缓存读命中稳居 95.1%–96.7%。',
      en: 'Standalone & organize sessions get 0 hidden injection; pull-first memory keeps prompt-cache reads at 95.1%–96.7% across 182k+ calls.',
    },
  },
  {
    id: 'clean_exit',
    icon: 'check',
    title: {
      zh: '不改默认 Node，不锁厂商，零成本退场',
      en: 'Zero Vendor Lock-In, Clean Exit',
    },
    body: {
      zh: '底座 MIT 开源默认 0 插件，低版本 Node 自动隔离安装；随时停止服务即可无痕退场，不留任何脏配置。',
      en: 'MIT core ships with 0 bundled plugins and never overrides your default Node; stop anytime with zero leftover mutation.',
    },
  },
];
