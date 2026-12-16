import type { Message } from '@ai-pier/core';
import { bundledPluginDisplay } from '../../../../../plugins/catalog.ts';
import type { UiLocale } from '../../i18n.tsx';

export type ShowcaseStepId = 'context' | 'matters' | 'ecosystem';

export interface ShowcaseStepSpec {
  id: ShowcaseStepId;
  index: string;
  name: string;
  principle: string;
  problem: string;
  guideSteps: readonly string[];
  targetView: 'console' | 'plugins';
  targetSessionId?: string;
}

export const SHOWCASE_PRIMARY_SESSION_ID = 'demo-mac-codex';
export const SHOWCASE_MATTER_LEAD_SESSION_ID = 'demo-matter-lead';
export const SHOWCASE_NON_GIT_SESSION_ID = 'demo-scratch-notes';

export const SHOWCASE_MATTER_SESSION_IDS = new Set([
  SHOWCASE_PRIMARY_SESSION_ID,
  SHOWCASE_MATTER_LEAD_SESSION_ID,
  'demo-devbox-agy',
  'demo-devbox-claude',
  'demo-mac-agy',
]);

export const SHOWCASE_NON_GIT_CWDS = new Set(['/Users/dev/scratch-notes']);

export function isShowcaseGitSession(sessionId?: string, cwd?: string): boolean {
  if (!sessionId && !cwd) return false;
  if (sessionId === SHOWCASE_NON_GIT_SESSION_ID) return false;
  if (cwd && SHOWCASE_NON_GIT_CWDS.has(cwd.trim())) return false;
  return true;
}

export function resolveActiveShowcaseStep(
  view: string,
  selectedSessionId?: string,
): ShowcaseStepId {
  if (view === 'plugins' || view === 'cron:automations' || view === 'usage:dashboard') {
    return 'ecosystem';
  }
  if (selectedSessionId === SHOWCASE_MATTER_LEAD_SESSION_ID) {
    return 'matters';
  }
  return 'context';
}

export const showcaseTaglineByLocale: Record<UiLocale, string> = {
  zh: '与 v0.11 生产工作台 1:1 对齐：交互体验跨设备 @ 上下文、右侧工作台工具、事项拍板、插件中心、定时任务、用量统计与默认网关。',
  en: 'Open multi-device substrate aligned 1:1 with v0.11 — explore @context, side workbench tools, Matters, plugins, Cron, Usage & default gateways.',
};

export function createShowcaseLeadSessionMeta(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    id: SHOWCASE_MATTER_LEAD_SESSION_ID,
    title: isEn
      ? 'Payment Gateway v0.11 Matter Coordinator'
      : '支付网关 v0.11 稳定性专项 · 事项主控',
    intro: isEn
      ? 'Coordinating cross-device fixes across Mac and Linux devboxes with staged top-level replies and decision escalation.'
      : '统筹跨设备排查、压测复核与发布拍板。',
  };
}

export function createShowcaseLeadMessages(
  sessionId: string,
  locale: UiLocale,
  atOffset: (offsetMs: number) => string,
): Message[] {
  const isEn = locale === 'en';
  return [
    {
      id: sessionId + '-ask',
      sourceMessageId: sessionId + '-u0',
      role: 'user',
      at: atOffset(-240_000),
      text: isEn
        ? 'Coordinate the payment gateway v0.11 reliability matter across Mac and Linux devboxes, verify P99 latency, and report staged results.'
        : '统筹支付网关 v0.11 稳定性专项：串联 Mac 与 Linux 开发机定位修复、复测 P99 延迟并分段汇报结论。',
    },
    {
      id: sessionId + '-t1',
      role: 'tool',
      at: atOffset(-238_000),
      completedAt: atOffset(-227_000),
      text: '',
      presentation: {
        kind: 'tool',
        name: 'session_read',
        actionKind: 'read',
        readPath: 'demo-devbox-agy · stream-writer.ts',
        status: 'completed',
      },
    },
    {
      id: sessionId + '-ans-1',
      sourceMessageId: sessionId + '-final-1',
      role: 'assistant',
      phase: 'final_answer',
      at: atOffset(-226_000),
      text: isEn
        ? '**Stage 1 · Root Cause Confirmed & Dispatched**\n\nPulled the 64KB chunk buffer root cause from Linux Devbox Agy App and dispatched the streaming flush fix to Mac Codex. Waiting for the load-test node wakeup to report P99 verification.'
        : '**阶段一 · 根因确认与跨设备派发**\n\n已读取 Linux 开发机 Agy App 定位的 64KB 流式缓冲根因，并同步派发至 Mac Codex 完成按块 flush 修复；等待压测节点唤醒回报 P99 回归结果。',
    },
    {
      id: sessionId + '-c2',
      sourceMessageId: sessionId + '-comm-2',
      role: 'assistant',
      phase: 'commentary',
      at: atOffset(-160_000),
      text: isEn
        ? 'Received load-test completion notice from bench node; verifying error budget before escalating rollout strategy.'
        : '收到压测节点完成通知，正在核验 1,005 并发会话错误率与延迟分布。',
    },
    {
      id: sessionId + '-t2',
      role: 'tool',
      at: atOffset(-158_000),
      completedAt: atOffset(-150_000),
      text: '',
      presentation: {
        kind: 'tool',
        name: 'shell',
        actionKind: 'command',
        command: { text: 'pier matter note "P99 74ms -> 42ms, 0 errors across 1,005 sessions"' },
        status: 'completed',
        output: 'Recorded shared matter memory entry.',
        durationMs: 410,
        exitCode: 0,
      },
    },
    {
      id: sessionId + '-ans-2',
      sourceMessageId: sessionId + '-final-2',
      role: 'assistant',
      phase: 'final_answer',
      at: atOffset(-149_000),
      text: isEn
        ? '**Stage 2 · Regression Passed · Ready for Decision**\n\nAll 1,005 concurrent sessions passed with P99 TTFB reduced from `74ms` to `42ms` (`-43%`) and zero dropped SSE frames. Please pick option **A / B / C** on the Decision Card above to proceed.'
        : '**阶段二 · 压测回归全绿 · 待你拍板发布节奏**\n\n千级并发压测已通过，P99 首字节延迟从 `74ms` 降至 `42ms`（下降 `43%`），断线补读零丢帧。请直接在上方**待拍板决策卡**点击 **A / B / C** 拍板下一步灰度策略。',
    },
  ];
}

export const showcaseStepsByLocale: Record<UiLocale, readonly ShowcaseStepSpec[]> = {
  zh: [
    {
      id: 'context',
      index: '01',
      name: '跨设备 @ 上下文与右侧工作台',
      principle: '「跨机 @ 零粘贴续聊，顶栏 工具 ⌄ 一键切入文件 / Diff / 终端 / 预览 / 屏幕」',
      problem:
        '同一控制台统一接入 Mac、Linux 开发机上的原生会话。支持跨设备 @ 提及穿透预览，点击顶栏「工具 ⌄」演练跨机工作台，切换至非 Git 目录会话时自动隐藏 Git 入口。',
      guideSteps: [
        '点击顶栏「工具 ⌄」切换文件 / Git Diff / 终端 / 预览（选中元素回传草稿）/ 屏幕',
        '点击消息中的 @排查支付回调超时与堆栈定位 芯片穿透预览，或在输入框敲 @ 跨设备引用',
        '切到左侧独立会话「本地发布备忘（非 Git 目录）」，观察顶栏「工具 ⌄」自动隐藏 Git 项',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: '事项主控、待拍板与多段直显',
      principle: '「一行 pier matter start 自举，主控视角拍板 A/B/C，多段正式回复顶层直显」',
      problem:
        '左侧事项树支持按主控视角聚焦；关键分歧通过升级版待拍板决策卡展示可展开理由与 A/B/C 一键决策，单轮内多段正式回复按阶段独立直显在顶层。',
      guideSteps: [
        '点击上方待拍板决策卡的「展开详细理由」或直接点击 A / B / C 按钮发起拍板',
        '向下滚动查看同一 turn 内两段独立直显的正式回复与各自折叠的「已工作 Xs」步骤',
        '在左侧事项栏切换「主控视角」快速过滤核心协调会话',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_LEAD_SESSION_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: '插件中心、定时任务、用量与默认网关',
      principle: '「8 大官方插件 + 纯 CLI/Skill 插件，Cron 调度、多通道用量与星标默认网关」',
      problem:
        '左栏与生产态 v0.11.0 1:1 对齐：顶部直达插件管理页与定时任务，底部「更多」查看跨设备多通道 Token 用量，「通道」一键星标默认网关与 Magpie / CLIProxyAPI / LiteLLM 预设。',
      guideSteps: [
        '浏览 8 大官方插件与纯 CLI 插件「已启用 · CLI / Skill」状态，可交互体验卸载/安装',
        '点左栏「定时任务」体验周期 Cron 与一次性触发任务，点左下「更多 → 用量」看跨机用量',
        '点左下「通道」点亮星标设为默认网关，并体验 Magpie / CLIProxyAPI / LiteLLM 双协议预设',
      ],
      targetView: 'plugins',
    },
  ],
  en: [
    {
      id: 'context',
      index: '01',
      name: 'Cross-Device @Context & Side Workbench',
      principle:
        '“@mention across machines with zero copy-paste, plus Tools ⌄ Files / Git / Terminal / Preview / Screen”',
      problem:
        'Unify native Codex, Claude Code, and Agy App sessions across Mac & Linux devboxes. Open Tools ⌄ for cross-device panels — Git auto-hides via watchVisibility on non-Git directories.',
      guideSteps: [
        'Open Tools ⌄ in the session header to try Files, Git Diff, Terminal, Preview (element-to-draft), and Screen',
        'Click @Investigate Payment Callback Timeout to slide open the Linux devbox session, or type @ in the composer',
        'Switch to “Scratch Release Notes (Non-Git Dir)” in the sidebar to see Git auto-hide in Tools ⌄',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: 'Matters, Decision Card & Multi-Reply',
      principle:
        '“Bootstrap with pier matter start, decide A/B/C in one click, read every formal reply at top level”',
      problem:
        'Focus on lead sessions with Supervisor View, resolve blockers via the upgraded A/B/C Decision Card with expandable rationale, and view multi-segment final_answer replies inline.',
      guideSteps: [
        'Expand the rationale on the Decision Card above or click option A / B / C to submit a decision',
        'Scroll the timeline to inspect two independent top-level formal replies within the same turn',
        'Toggle Supervisor View in the left Matters block to focus on coordinator threads',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_LEAD_SESSION_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: 'Plugins, Cron, Usage & Default Gateways',
      principle:
        '“8 official plugins + CLI/Skill status, Cron schedules, Usage analytics & starred default gateways”',
      problem:
        'Left rail matches production v0.11.0 1:1: open Plugins & Automations at the top, Usage analytics under More, and star per-protocol default gateways or Magpie / CLIProxyAPI / LiteLLM presets.',
      guideSteps: [
        'Inspect all 8 official plugins plus the pure CLI plugin “Enabled · CLI / Skill” badge (toggle install/uninstall)',
        'Open Cron in the left rail for recurring & one-shot tasks, or More → Usage for cross-device token stats',
        'Open Gateways to star a default provider per wireApi and preview Magpie / CLIProxyAPI / LiteLLM presets',
      ],
      targetView: 'plugins',
    },
  ],
};

export interface ShowcasePluginEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  display?: (typeof bundledPluginDisplay)[keyof typeof bundledPluginDisplay];
  installed: boolean;
  active: boolean;
  managed: boolean;
  official: boolean;
  hasServer: boolean;
  hasWeb: boolean;
  hasNode: boolean;
  cliOnly?: boolean;
  commands?: readonly string[];
}

export function createShowcasePluginsInventory(locale: UiLocale): ShowcasePluginEntry[] {
  const isEn = locale === 'en';
  const officialIds = Object.keys(bundledPluginDisplay) as Array<keyof typeof bundledPluginDisplay>;
  const officialEntries: ShowcasePluginEntry[] = officialIds.map((id) => ({
    id,
    name: bundledPluginDisplay[id].name,
    version: '0.11.0',
    display: bundledPluginDisplay[id],
    installed: true,
    active: true,
    managed: true,
    official: true,
    hasServer: true,
    hasWeb: true,
    hasNode:
      id === 'files' || id === 'git' || id === 'terminal' || id === 'preview' || id === 'screen',
    commands: [id === 'matters' ? 'matter' : id],
  }));

  const cliOnlyPlugin: ShowcasePluginEntry = {
    id: 'cli-release-notes',
    name: isEn ? 'Release Notes CLI' : '发版日志助手 (CLI)',
    version: '0.4.2',
    description: isEn
      ? 'Pure CLI & progressive Skill plugin — generates changelogs via pier release-notes with zero daemon overhead.'
      : '示例纯 CLI / Skill 插件：通过 pier release-notes 生成发版说明，无常驻服务开销。',
    installed: true,
    active: true,
    managed: false,
    official: false,
    hasServer: false,
    hasWeb: false,
    hasNode: false,
    cliOnly: true,
    commands: ['release-notes'],
  };

  const [firstOfficial, ...restOfficial] = officialEntries;
  return firstOfficial ? [firstOfficial, cliOnlyPlugin, ...restOfficial] : [cliOnlyPlugin];
}

export interface ShowcaseCronJob {
  id: string;
  name: string;
  kind: 'cron' | 'once';
  schedule: string;
  timezone: string;
  targetDevice: string;
  targetAgent: string;
  prompt: string;
  enabled: boolean;
  lastStatus: 'succeeded' | 'scheduled';
  lastRunAt: string;
  nextRunAt: string;
}

export function getShowcaseCronJobs(locale: UiLocale): ShowcaseCronJob[] {
  const isEn = locale === 'en';
  return [
    {
      id: 'cron-nightly-regression',
      name: isEn ? 'Weekday Gateway Regression Check' : '工作日网关回归巡检',
      kind: 'cron',
      schedule: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      targetDevice: isEn ? 'Linux Devbox' : 'Linux 开发机',
      targetAgent: 'Claude Code',
      prompt: isEn
        ? 'Run `pnpm test:gateway` and summarize any P99 latency regressions.'
        : '执行 `pnpm test:gateway` 并汇总 P99 延迟异常与失败用例。',
      enabled: true,
      lastStatus: 'succeeded',
      lastRunAt: isEn ? 'Today 09:00' : '今天 09:00',
      nextRunAt: isEn ? 'Tomorrow 09:00' : '明天 09:00',
    },
    {
      id: 'cron-node-heartbeat',
      name: isEn ? 'Cross-Device Node Health Digest' : '跨设备节点状态摘要',
      kind: 'cron',
      schedule: '*/30 * * * *',
      timezone: 'UTC',
      targetDevice: isEn ? 'Load-Test Node' : '压测节点',
      targetAgent: 'Agy CLI',
      prompt: isEn
        ? 'Verify paired node WSS heartbeats and report queue backlog if > 5.'
        : '核查配对节点 WSS 心跳与事件积压，超过 5 条立即提醒。',
      enabled: true,
      lastStatus: 'succeeded',
      lastRunAt: isEn ? '12m ago' : '12 分钟前',
      nextRunAt: isEn ? 'In 18m' : '18 分钟后',
    },
    {
      id: 'once-canary-verify',
      name: isEn ? 'Canary 25% Rollout Verification (One-shot)' : '灰度 25% 放量复核（一次性触发）',
      kind: 'once',
      schedule: '2026-12-17 14:30',
      timezone: 'Asia/Shanghai',
      targetDevice: isEn ? 'Mac Workstation' : 'Mac 工作站',
      targetAgent: 'Codex',
      prompt: isEn
        ? 'Wake up coordinator session to verify canary error budget after 30 minutes of traffic.'
        : '30 分钟后自动唤醒主控会话，复核灰度 25% 流量后的错误率与首字节耗时。',
      enabled: true,
      lastStatus: 'scheduled',
      lastRunAt: isEn ? 'Pending' : '待触发',
      nextRunAt: isEn ? 'Tomorrow 14:30' : '明天 14:30',
    },
  ];
}

export interface ShowcaseUsageSummary {
  totalTokens: string;
  inputTokens: string;
  outputTokens: string;
  cacheReadTokens: string;
  estimatedCost: string;
  channels: ReadonlyArray<{
    name: string;
    wireApi: string;
    tokens: string;
    sharePct: number;
    cost: string;
  }>;
  devices: ReadonlyArray<{
    name: string;
    sessions: number;
    tokens: string;
    sharePct: number;
  }>;
}

export function getShowcaseUsageData(locale: UiLocale, range: '7d' | '30d'): ShowcaseUsageSummary {
  const isEn = locale === 'en';
  if (range === '30d') {
    return {
      totalTokens: '42.8M',
      inputTokens: '29.4M',
      outputTokens: '5.1M',
      cacheReadTokens: '8.3M',
      estimatedCost: '$68.40',
      channels: [
        {
          name: 'Magpie Gateway',
          wireApi: 'openai-responses',
          tokens: '21.6M',
          sharePct: 50,
          cost: '$34.20',
        },
        {
          name: isEn ? 'CLIProxyAPI (Anthropic)' : 'CLIProxyAPI · Anthropic',
          wireApi: 'anthropic-messages',
          tokens: '14.3M',
          sharePct: 34,
          cost: '$23.90',
        },
        {
          name: isEn ? 'Native Runtime' : '原生直连通道',
          wireApi: 'native',
          tokens: '6.9M',
          sharePct: 16,
          cost: '$10.30',
        },
      ],
      devices: [
        {
          name: isEn ? 'Linux Devbox' : 'Linux 开发机',
          sessions: 46,
          tokens: '22.1M',
          sharePct: 52,
        },
        {
          name: isEn ? 'Mac Workstation' : 'Mac 工作站',
          sessions: 31,
          tokens: '14.9M',
          sharePct: 35,
        },
        { name: isEn ? 'Load-Test Node' : '压测节点', sessions: 14, tokens: '5.8M', sharePct: 13 },
      ],
    };
  }
  return {
    totalTokens: '11.4M',
    inputTokens: '7.6M',
    outputTokens: '1.5M',
    cacheReadTokens: '2.3M',
    estimatedCost: '$18.20',
    channels: [
      {
        name: 'Magpie Gateway',
        wireApi: 'openai-responses',
        tokens: '5.9M',
        sharePct: 52,
        cost: '$9.10',
      },
      {
        name: isEn ? 'CLIProxyAPI (Anthropic)' : 'CLIProxyAPI · Anthropic',
        wireApi: 'anthropic-messages',
        tokens: '3.7M',
        sharePct: 32,
        cost: '$6.40',
      },
      {
        name: isEn ? 'Native Runtime' : '原生直连通道',
        wireApi: 'native',
        tokens: '1.8M',
        sharePct: 16,
        cost: '$2.70',
      },
    ],
    devices: [
      { name: isEn ? 'Linux Devbox' : 'Linux 开发机', sessions: 14, tokens: '6.1M', sharePct: 54 },
      { name: isEn ? 'Mac Workstation' : 'Mac 工作站', sessions: 9, tokens: '3.8M', sharePct: 33 },
      { name: isEn ? 'Load-Test Node' : '压测节点', sessions: 4, tokens: '1.5M', sharePct: 13 },
    ],
  };
}
