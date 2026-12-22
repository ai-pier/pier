import type { IconName } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type {
  DocsOverlayManifest,
  OverlayLiveWorkbenchRule,
  TrustCardId,
} from './docs-overlay-sanitize.ts';

export type Localized = Record<UiLocale, string>;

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

export const ROUND_1_PROMPT: Localized = {
  zh: '帮我并行推进 v0.16 发布：Mac 上做核心收尾，同时拉调研子线写定位对比，最后自动汇总成一页汇报。',
  en: 'Run v0.16 launch in parallel: polish core on Mac, draft positioning research, then auto-summarize a one-pager.',
};

export const BASELINE_MEMORY: LiveMemoryItem = {
  id: 'mem-baseline',
  tag: { zh: '基线', en: 'Base' },
  title: { zh: 'v0.16 实测基线', en: 'v0.16 Verified Baseline' },
  detail: {
    zh: '首屏 JS -54.5% · 缓存命中 95.1%–96.7%',
    en: 'Mobile JS -54.5% · Cache hit 95.1%–96.7%',
  },
};

export const ROUND_1_TABLE: ReadonlyArray<{
  readonly track: Localized;
  readonly status: Localized;
  readonly effort: Localized;
}> = [
  {
    track: { zh: '核心收尾（Mac）', en: 'Core Polish (Mac)' },
    status: { zh: '已完成', en: 'Done' },
    effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
  },
  {
    track: { zh: '竞品调研（非代码）', en: 'Research (Non-code)' },
    status: { zh: '已完成 · 已隐 Git', en: 'Done · Git hidden' },
    effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
  },
  {
    track: { zh: '数据校验（Linux）', en: 'Metrics Check (Linux)' },
    status: { zh: '已完成', en: 'Done' },
    effort: { zh: 'xhigh（隐式继承）', en: 'xhigh (inherited)' },
  },
];

export const PDF_ARTIFACT_PREVIEW = {
  fileName: 'v0.16-summary.pdf',
  title: {
    zh: 'v0.16 发布定位与实测一页汇报',
    en: 'v0.16 Launch Positioning & Verified One-Pager',
  },
  sections: [
    {
      heading: { zh: '1. 跨设备并发进度', en: '1. Parallel Track Delivery' },
      body: {
        zh: 'Mac 核心收尾、非代码调研线（自动隐藏 Git 噪音）与 Linux 数据校验全部回传精简 receipt，0 次手动切窗口。',
        en: 'Mac core polish, non-code research (Git chrome hidden), and Linux metrics check returned compact receipts with 0 tab hops.',
      },
    },
    {
      heading: { zh: '2. 硬实测数据口径', en: '2. Verified Telemetry' },
      body: {
        zh: '移动端首屏 JS 1,278.3 KB → 581.9 KB（-54.5%）；182,196 条本机调用缓存命中 95.1%–96.7%；空载 CPU 稳态个位数。',
        en: 'Mobile sync JS 1,278.3 KB → 581.9 KB (-54.5%); prompt-cache read hit 95.1%–96.7% across 182,196 local calls; single-digit idle CPU.',
      },
    },
  ],
} as const;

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
      zh: '已记住，已写入本事项共享记忆 preferences，后续所有派发与子会话自动生效。',
      en: 'Saved to shared Matter memory (preferences). Every subsequent dispatch and child session will follow it.',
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
      zh: '好，按刚定好的规矩，再并发起草一版对外推广稿和发布检查清单。',
      en: 'Great — following the new rule, draft the launch post and release checklist in parallel.',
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
      zh: '已记住，已写入共享记忆 preferences 并开启子任务 xhigh 继承拦截，后续派发自动降档省额。',
      en: 'Saved to shared memory (preferences) with child xhigh inheritance guard enabled for all upcoming dispatches.',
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
      zh: '好，按刚定好的规矩，再并发起草一版对外推广稿和发布检查清单。',
      en: 'Great — following the new rule, draft the launch post and release checklist in parallel.',
    },
  },
];

export function resolveLiveRuleOptions(
  overlay: DocsOverlayManifest | null,
): readonly LiveRuleOption[] {
  const extra = overlay?.liveWorkbenchOverlay?.extraRules ?? [];
  if (extra.length === 0) return BUILTIN_RULE_OPTIONS;
  const mapped: OverlayRuleOption[] = extra.map((rule) => ({
    kind: 'overlay',
    id: rule.id,
    chipLabel: rule.chipLabel,
    ...(rule.chipHint ? { chipHint: rule.chipHint } : {}),
    userPrompt: rule.userPrompt,
    coordinatorAck: rule.coordinatorAck,
    memoryTitle: rule.memoryTitle,
    memoryDetail: rule.memoryDetail,
    round2Prompt: rule.round2Prompt,
    overlayRule: rule,
  }));
  return [...BUILTIN_RULE_OPTIONS, ...mapped];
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
