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
export type OnboardingStage = 1 | 2 | 3 | 4 | 5 | 6;

export type BuiltinRuleChoice = 'concise_and_review' | 'save_quota_no_xhigh';
export type LiveRuleChoice = BuiltinRuleChoice | string;

export type LiveSimStage =
  | 's1_ready'
  | 's1_running'
  | 's1_done'
  | 's2_running'
  | 's2_done'
  | 's2_memory_saved'
  | 's2_rule_running'
  | 's2_rule_done'
  | 's3_ready'
  | 's3_running'
  | 's3_done'
  | 's4_ready'
  | 's4_running'
  | 's4_done'
  | 's5_ready';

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

export interface LiveMentionPeek {
  readonly token: Localized;
  readonly device: Localized;
  readonly sessionTitle: Localized;
  readonly digest: Localized;
}

export interface LiveSimMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'coordinator' | 'event' | 'inbound';
  readonly senderLabel?: Localized;
  readonly text: Localized;
  readonly mentionPeek?: LiveMentionPeek;
  readonly reassureStrip?: Localized;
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
  readonly mobileHint?: Localized;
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

export interface OverlayStage4Option {
  readonly kind: 'overlay';
  readonly id: string;
  readonly targetMatterId?: MatterKey;
  readonly chipLabel: Localized;
  readonly chipHint?: Localized;
  readonly overlayRule: OverlayLiveWorkbenchRule;
}

export interface StageStepDef {
  readonly id: OnboardingStage;
  readonly numeral: string;
  readonly label: Localized;
}

export interface LiveDeviceDef {
  readonly id: string;
  readonly name: Localized;
  readonly role: Localized;
}

export interface LiveMatterSpec {
  readonly id: MatterKey;
  readonly title: Localized;
  readonly shortTitle: Localized;
  readonly demoLeadSessionId: string;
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
}

export const STAGE_STEPS_DEFAULT: readonly StageStepDef[] = [
  { id: 1, numeral: '①', label: { zh: '单个会话', en: 'Single Thread' } },
  { id: 2, numeral: '②', label: { zh: '升级事项', en: 'Upgrade to Matter' } },
  { id: 3, numeral: '③', label: { zh: '多事项隔离', en: 'Multi-Matter' } },
  { id: 4, numeral: '④', label: { zh: '多设备联合', en: 'Multi-Device' } },
  { id: 5, numeral: '⑤', label: { zh: '自写插件魔改', en: 'Custom Plugin' } },
  { id: 6, numeral: '⑥', label: { zh: '总览', en: 'Overview' } },
];

export function resolveStageSteps(overlay: DocsOverlayManifest | null): readonly StageStepDef[] {
  const channelLabel = overlay?.demoChannelTab?.tabLabel;
  if (!channelLabel) return STAGE_STEPS_DEFAULT;
  return STAGE_STEPS_DEFAULT.map((step) =>
    step.id === 4
      ? {
          ...step,
          label: {
            zh: `多设备 & ${channelLabel.zh}`,
            en: `Multi-Device & ${channelLabel.en}`,
          },
        }
      : step,
  );
}

export const LIVE_DEVICES: readonly LiveDeviceDef[] = [
  { id: 'mac', name: { zh: 'Mac', en: 'Mac' }, role: { zh: '本机', en: 'Local' } },
  {
    id: 'linux-bench',
    name: { zh: 'Linux 压测机', en: 'Linux Bench' },
    role: { zh: '远端', en: 'Remote' },
  },
];

export const STAGE1_THREAD_TITLE: Localized = {
  zh: 'Mac · Codex · 订单回调排查',
  en: 'Mac · Codex · Callback Latency',
};

export const STAGE1_PROMPT: Localized = {
  zh: '帮我看下订单回调 P99 延迟为什么老是抖动，先给个定位思路。',
  en: 'Can you check why order callback P99 latency keeps spiking and suggest where to look?',
};

export const STAGE2_UPGRADE_PROMPT: Localized = {
  zh: '这事有点大，按刚才的思路帮我建个「星海网关优化」事项，你当主控拆开同时改代码、补单测、跑压测吧。',
  en: 'This is bigger than a quick fix—turn this thread into a "Starlight Gateway" Matter as lead, and split fix, tests, and load check in parallel.',
};

export const STAGE3_RESEARCH_PROMPT: Localized = {
  zh: '帮我结合最近压测数据整理一版 Q1 竞品对比一页纸，导出 PDF 给我看。',
  en: 'Draft a one-page Q1 competitor brief using our latest benchmarks and export a PDF preview.',
};

export const STAGE4_CROSS_DEVICE_PROMPT: Localized = {
  zh: '@Linux压测机-流式回归 把那边刚跑完的 1,005 并发压测结论直接带过来，合并进发布清单。',
  en: '@Linux-Bench-Regression Pull the 1,005-session load test results from the Linux box into our release checklist.',
};

export const STAGE4_MENTION_PEEK: LiveMentionPeek = {
  token: { zh: '@Linux压测机-流式回归', en: '@Linux-Bench-Regression' },
  device: { zh: 'Linux 压测机 · 在线', en: 'Linux Bench · Online' },
  sessionTitle: {
    zh: '流式回调 1,005 并发压测回归',
    en: 'Streaming Callback 1,005-Session Regression',
  },
  digest: {
    zh: 'P99 稳在 42ms（降幅 77%）· 缓存读命中 95.1%–96.7% · 0 丢帧 · 后台安静轻占用',
    en: 'P99 steady at 42ms (-77%) · cache hit 95.1%–96.7% · 0 dropped frames · quiet background footprint',
  },
};

export const LIVE_MATTERS: readonly LiveMatterSpec[] = [
  {
    id: 'matter_a',
    title: { zh: '星海网关优化', en: 'Starlight Gateway' },
    shortTitle: { zh: '星海网关优化', en: 'Starlight Gateway' },
    demoLeadSessionId: 'demo-matter-a-lead',
    initialMemories: [
      {
        id: 'mem-a-spec',
        tag: { zh: '规范', en: 'Spec' },
        title: { zh: '按块即时 flush · 独立 worktree', en: 'Per-chunk flush · isolated worktree' },
        detail: {
          zh: '核心改动串行跑单测，保留原终端历史',
          en: 'Serial tests for core fixes; native CLI history intact',
        },
      },
      {
        id: 'mem-a-bench',
        tag: { zh: '基准', en: 'Bench' },
        title: { zh: 'P99 42ms · 缓存命中 95.1%–96.7%', en: 'P99 42ms · Cache hit 95.1%–96.7%' },
        detail: {
          zh: '流式按块即时输出，弱网零丢帧',
          en: 'Per-chunk streaming flush with zero dropped frames',
        },
      },
    ],
    round1Table: [
      {
        track: { zh: '改代码（按块 flush）', en: 'Fix (per-chunk flush)' },
        status: { zh: '已完成', en: 'Done' },
        effort: { zh: '高档深度 · 继承', en: 'Heavy · inherited' },
      },
      {
        track: { zh: '补回归单测', en: 'Add Regression Tests' },
        status: { zh: '18 项全绿', en: '18 passed' },
        effort: { zh: '高档深度 · 继承', en: 'Heavy · inherited' },
      },
      {
        track: { zh: '跑 P99 压测', en: 'Run P99 Load Check' },
        status: { zh: '188ms → 42ms', en: '188ms → 42ms' },
        effort: { zh: '高档深度 · 继承', en: 'Heavy · inherited' },
      },
    ],
    pdfArtifact: {
      fileName: 'starlight-gateway-check.pdf',
      title: {
        zh: '星海网关优化初版实测对比',
        en: 'Starlight Gateway Optimization Summary',
      },
      sections: [
        {
          heading: { zh: '1. 根因与修复', en: '1. Root Cause & Fix' },
          body: {
            zh: 'stream-writer.ts 去除 64KB 攒包等待，改为按块即时 flush，单测 18 项全绿。',
            en: 'Removed the 64KB frame buffer wait in stream-writer.ts for immediate per-chunk flush; 18 unit tests pass.',
          },
        },
        {
          heading: { zh: '2. 实测基准', en: '2. Verified Benchmarks' },
          body: {
            zh: '订单回调 P99 从 188ms 降至 42ms；本机 18.2 万条调用缓存命中 95.1%–96.7%。',
            en: 'Order callback P99 dropped from 188ms to 42ms; 95.1%–96.7% prompt-cache hit across 182k+ local calls.',
          },
        },
      ],
    },
  },
  {
    id: 'matter_b',
    title: { zh: 'Q1 竞品调研与推广', en: 'Q1 Competitor Research' },
    shortTitle: { zh: 'Q1 竞品调研', en: 'Q1 Research' },
    demoLeadSessionId: 'demo-matter-b-lead',
    initialMemories: [
      {
        id: 'mem-b-data',
        tag: { zh: '口径', en: 'Data' },
        title: { zh: '纯一手数据 · 结论先行', en: 'First-hand data · takeaways first' },
        detail: {
          zh: '纯对外脱敏口径，只引公开可核验实测',
          en: 'Public-safe copy citing only verifiable first-hand metrics',
        },
      },
      {
        id: 'mem-b-pdf',
        tag: { zh: '产物', en: 'Output' },
        title: { zh: '产物直出 PDF 一页纸', en: 'Export direct PDF one-pager' },
        detail: {
          zh: '面向产品与业务方，一屏看清差异点',
          en: 'Clear executive brief ready to share',
        },
      },
    ],
    round1Table: [],
    pdfArtifact: {
      fileName: 'q1-brief.pdf',
      title: {
        zh: 'Q1 竞品对比与推广一页纸（q1-brief.pdf）',
        en: 'Q1 Competitor Brief One-Pager (q1-brief.pdf)',
      },
      sections: [
        {
          heading: { zh: '1. 核心差异点', en: '1. Core Differentiation' },
          body: {
            zh: '零入侵直连原生会话 + 多事项独立记忆零串味 + 跨机 @session 与手机随时接手。',
            en: 'Zero-hijack native sessions, strictly isolated Matter memory, and cross-device @session + mobile handoff.',
          },
        },
        {
          heading: { zh: '2. 一手实测数据', en: '2. First-Hand Telemetry' },
          body: {
            zh: '回调 P99 42ms；移动端首屏 JS 降幅 54.5%；18.2 万条本机调用缓存读命中 95.1%–96.7%。',
            en: 'Callback P99 42ms; mobile sync JS -54.5%; 95.1%–96.7% cache hit across 182k+ local calls.',
          },
        },
      ],
    },
  },
];

export function getLiveMatter(id: MatterKey): LiveMatterSpec {
  return LIVE_MATTERS.find((m) => m.id === id) ?? LIVE_MATTERS[0];
}

export const BUILTIN_RULE_OPTIONS: readonly BuiltinRuleOption[] = [
  {
    kind: 'builtin',
    id: 'concise_and_review',
    chipLabel: {
      zh: '3 点结论 + 改核心代码拉另一模型复查',
      en: '3 bullets + cross-model review',
    },
    chipHint: { zh: '插话写记忆', en: 'Steer Memory' },
    userPrompt: {
      zh: '记住：以后汇报别用长表格，直接给 3 点结论，改核心代码前拉另一个模型复查。',
      en: 'Remember: skip long tables from now on — give 3 bullet takeaways, and pull another model to review core changes.',
    },
    coordinatorAck: {
      zh: '记住了，已写入「星海网关优化」专属记忆（绝不串到其他事项），下一轮立刻按新规矩执行。',
      en: 'Got it — saved exclusively to Starlight Gateway memory (other Matters stay clean) and active next turn.',
    },
    memoryTitle: {
      zh: '3 点结论 · 改核心代码前跨模型复查',
      en: '3 bullets · cross-model core review',
    },
    memoryDetail: {
      zh: '告别长表格，核心改动自动拉另一模型只读把关',
      en: 'No long tables; auto-dispatch a second model for read-only review',
    },
    round2Prompt: {
      zh: '按刚才定好的规矩，把核心改动再拉另一模型复查一遍，给我发布前结论。',
      en: 'Following that rule, run a cross-model review on the core fix and give me the pre-release takeaways.',
    },
  },
  {
    kind: 'builtin',
    id: 'save_quota_no_xhigh',
    chipLabel: {
      zh: '普通子任务自动降档省额度',
      en: 'Auto-downshift routine children to save quota',
    },
    chipHint: { zh: '省额护盘', en: 'Quota Guard' },
    userPrompt: {
      zh: '记住：以后普通子任务别沿用最高推理档位，自动降档省额度。',
      en: "Remember: don't let routine child tasks inherit the heaviest reasoning tier — auto-downshift to save quota.",
    },
    coordinatorAck: {
      zh: '记住了，已写入「星海网关优化」专属记忆，后续常规子任务自动降档到常规深度省额度。',
      en: 'Got it — saved to Starlight Gateway memory. Routine child tasks now auto-downshift to balanced effort.',
    },
    memoryTitle: {
      zh: '子任务自动降档 · 高耗深度 → 常规档',
      en: 'Auto-downshift children · heavy → balanced',
    },
    memoryDetail: {
      zh: '常规子任务自动用均衡档位，省额度又提速',
      en: 'Routine child tasks stay fast and light without burning heavy quota',
    },
    round2Prompt: {
      zh: '按刚定好的规矩，顺手并行补齐发布说明和上线检查清单。',
      en: 'Following that rule, draft the release note and launch checklist in parallel.',
    },
  },
];

export function resolveLiveRuleOptions(
  overlay: DocsOverlayManifest | null,
  matterId: MatterKey = 'matter_a',
): readonly LiveRuleOption[] {
  const extra = (overlay?.liveWorkbenchOverlay?.extraRules ?? []).filter(
    (rule) => !rule.targetMatterId || rule.targetMatterId === matterId,
  );
  if (extra.length === 0) return BUILTIN_RULE_OPTIONS;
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
  return [...BUILTIN_RULE_OPTIONS, ...mapped];
}

export function resolveStage4OverlayOptions(
  overlay: DocsOverlayManifest | null,
): readonly OverlayStage4Option[] {
  const extra = overlay?.liveWorkbenchOverlay?.extraRules ?? [];
  return extra.map((rule) => ({
    kind: 'overlay',
    id: rule.id,
    ...(rule.targetMatterId ? { targetMatterId: rule.targetMatterId } : {}),
    chipLabel: rule.chipLabel,
    ...(rule.chipHint ? { chipHint: rule.chipHint } : {}),
    overlayRule: rule,
  }));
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
      zh: '主控并发派活并自动收进展接力汇总，不用在终端与聊天框之间当人肉路由器。',
      en: 'Lead dispatches parallel tracks and auto-relays receipts — zero manual tab switching.',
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
    label: { zh: '后台占用', en: 'Background' },
    value: { zh: '轻快安静', en: 'Ultra-light' },
    evidence: {
      zh: '常驻后台资源占用极低，多设备长会话并发同步依然流畅、零丢事件。',
      en: 'Quiet, low-overhead background sync keeps multi-device long sessions smooth with zero dropped events.',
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
      zh: '普通独立会话与纯归类会话 0 提示词注入，事项共享记忆按需读取；实测缓存读命中稳居 95.1%–96.7%。',
      en: 'Standalone & organize sessions get 0 hidden injection; on-demand Matter memory keeps prompt-cache reads at 95.1%–96.7%.',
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
