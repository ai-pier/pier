import type { Message } from '@ai-pier/core';
import { bundledPluginDisplay } from '../../../../../plugins/catalog.ts';
import type { UiLocale } from '../../i18n.tsx';

export type ShowcaseStepId = 'context' | 'matters' | 'ecosystem' | 'custom-plugin' | 'overview';

/** On-demand Step 05 Overview workspace view; its key is `<pluginId>:<viewId>`. */
export const SHOWCASE_OVERVIEW_PLUGIN_ID = 'showcase-overview';
export const SHOWCASE_OVERVIEW_VIEW_ID = 'overview';
export const SHOWCASE_OVERVIEW_VIEW_KEY = `${SHOWCASE_OVERVIEW_PLUGIN_ID}:${SHOWCASE_OVERVIEW_VIEW_ID}`;

export interface ShowcaseStepSpec {
  id: ShowcaseStepId;
  index: string;
  name: string;
  compactName: string;
  shortName: string;
  principle: string;
  actionHint: string;
  targetView: 'console' | 'plugins';
  targetSessionId?: string;
  explicitActive?: boolean;
}

export const SHOWCASE_PRIMARY_SESSION_ID = 'demo-mac-codex';
export const SHOWCASE_MATTER_A_LEAD_ID = 'demo-matter-a-lead';
export const SHOWCASE_MATTER_B_LEAD_ID = 'demo-matter-b-lead';
export const SHOWCASE_MATTER_LEAD_SESSION_ID = SHOWCASE_MATTER_A_LEAD_ID;
export const SHOWCASE_NON_GIT_SESSION_ID = 'demo-scratch-notes';

export const SHOWCASE_MATTER_A_SESSION_IDS = new Set([
  SHOWCASE_MATTER_A_LEAD_ID,
  SHOWCASE_PRIMARY_SESSION_ID,
  'demo-devbox-agy',
  'demo-devbox-claude',
]);

export const SHOWCASE_MATTER_B_SESSION_IDS = new Set([
  SHOWCASE_MATTER_B_LEAD_ID,
  SHOWCASE_NON_GIT_SESSION_ID,
]);

export const SHOWCASE_MATTER_SESSION_IDS = new Set([
  ...SHOWCASE_MATTER_A_SESSION_IDS,
  ...SHOWCASE_MATTER_B_SESSION_IDS,
]);

export const SHOWCASE_NON_GIT_CWDS = new Set([
  '/Users/alex/q1-launch-gtm',
  '/Users/dev/scratch-notes',
]);

export function isShowcaseGitSession(sessionId?: string, cwd?: string): boolean {
  if (!sessionId && !cwd) return false;
  if (sessionId === SHOWCASE_NON_GIT_SESSION_ID || sessionId === SHOWCASE_MATTER_B_LEAD_ID) {
    return false;
  }
  if (cwd && SHOWCASE_NON_GIT_CWDS.has(cwd.trim())) return false;
  return true;
}

export function resolveActiveShowcaseStep(
  view: string,
  selectedSessionId?: string,
): ShowcaseStepId {
  if (view === SHOWCASE_OVERVIEW_VIEW_KEY) return 'overview';
  if (view === 'plugins' || view === 'cron:automations' || view === 'usage:dashboard') {
    return 'ecosystem';
  }
  if (
    selectedSessionId === SHOWCASE_MATTER_A_LEAD_ID ||
    selectedSessionId === SHOWCASE_MATTER_B_LEAD_ID
  ) {
    return 'matters';
  }
  return 'context';
}

export const showcaseTaglineByLocale: Record<UiLocale, string> = {
  zh: '直接体验真实多设备工作台：双事项独立记忆、并行复核一键拍板、一句话代配插件与定时任务。',
  en: 'Try the real multi-device workbench: isolated Matter memories, parallel review sign-offs, and one-line automation setup.',
};

export function createShowcaseLeadSessionMeta(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    id: SHOWCASE_MATTER_A_LEAD_ID,
    title: isEn ? 'Starlight Gateway v2.0 · Lead' : '星海网关 v2.0 · 主控',
    intro: isEn
      ? 'Coordinating streaming flush fix, load benchmark, cross-model review, and rollout sign-off across Mac and Linux.'
      : '统筹星海网关 v2.0 流式修复、千级并发压测、异构模型交叉复核与上线节奏拍板。',
  };
}

export function createShowcaseMatterBLeadMeta(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    id: SHOWCASE_MATTER_B_LEAD_ID,
    title: isEn ? 'Q1 Research & Launch GTM · Lead' : 'Q1 竞品与推广 · 主控',
    intro: isEn
      ? 'Coordinating competitor analysis, public-safe launch story, and one-page .pdf briefing with its own isolated memory.'
      : '统筹 Q1 竞品对比、对外卖点定稿与一页 .pdf 发布报告，拥有与研发线完全隔离的专属记忆。',
  };
}

export function createShowcaseLeadMessages(
  sessionId: string,
  locale: UiLocale,
  atOffset: (offsetMs: number) => string,
): Message[] {
  const isEn = locale === 'en';
  if (sessionId === SHOWCASE_MATTER_B_LEAD_ID) {
    return [
      {
        id: sessionId + '-ask',
        sourceMessageId: sessionId + '-u0',
        role: 'user',
        at: atOffset(-190_000),
        text: isEn
          ? 'Coordinate Q1 competitor research and launch messaging: keep copy jargon-free, cite verified metrics only, and deliver a one-page .pdf brief.'
          : '并行推进 Q1 竞品调研与发布推广：全篇脱敏、零工程黑话、仅引用一手公开实测数据，并汇总成一页 .pdf 报告。',
      },
      {
        id: sessionId + '-ans-1',
        sourceMessageId: sessionId + '-final-1',
        role: 'assistant',
        phase: 'final_answer',
        at: atOffset(-140_000),
        text: isEn
          ? '**Stage 1 · Competitor Brief & Public Positioning Ready**\n\nFinished competitor comparison and hero positioning using this Matter’s own `[Guard]` and `[Style]` memory (completely isolated from Starlight Gateway v2.0). Use the one-click chips above to add a new rule strictly to this Matter.'
          : '**阶段一 · 竞品对比与对外卖点已就绪**\n\n已严格遵循本事项专属的 `[红线]` 与 `[风格]` 记忆完成竞品梳理与卖点定稿（与星海网关研发记忆完全隔离）。可直接点上方一键芯片给本事项写入新规矩并观察独立生效。',
      },
    ];
  }
  return [
    {
      id: sessionId + '-ask',
      sourceMessageId: sessionId + '-u0',
      role: 'user',
      at: atOffset(-240_000),
      text: isEn
        ? 'Run Starlight Gateway v2.0 in parallel across Mac and Linux: keep reasoning depth lightweight on routine tracks, run a second-model review, and report back in stages.'
        : '并行推进星海网关 v2.0 迭代：串联 Mac 流式修复与 Linux 压测，常规子任务自动省额降档，再拉另一套模型交叉复核并分段汇报。',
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
        ? '**Stage 1 · Parallel Dispatch & Smart Quota Guard**\n\nPulled the streaming buffer root cause from the Linux devbox and dispatched 3 parallel tracks. Routine tracks were automatically matched to balanced reasoning depth to protect weekly quota.'
        : '**阶段一 · 多线并行推进与省额护盘**\n\n已读取 Linux 开发机定位的流式缓冲根因，并发推进流式修复、千级压测与契约校验 3 条子线；常规子任务已自动匹配均衡思考深度，避免过度消耗额度。',
    },
    {
      id: sessionId + '-c2',
      sourceMessageId: sessionId + '-comm-2',
      role: 'assistant',
      phase: 'commentary',
      at: atOffset(-160_000),
      text: isEn
        ? 'Second-model review and slow-network checks completed; summarizing rollout options for your decision.'
        : '已收到异构模型交叉复核与弱网回归结果，正在整理上线节奏选项供你拍板。',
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
        command: { text: 'pier matter note "P99 42ms verified, cross-review passed, 0 blockers"' },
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
        ? '**Stage 2 · Cross-Review Passed · Ready for Your Decision**\n\nAll checks and slow-network replays passed with P99 at 42ms and zero blockers. Pick option **A / B / C** on the Decision Card above, or try writing a live rule strictly to this Matter.'
        : '**阶段二 · 交叉复核全绿 · 等待你一键拍板**\n\n星海网关 v2.0 回归通过、P99 稳定 42ms 且弱网断线补读零丢帧。请直接在上方**待拍板决策卡**点击 **A / B / C** 决定上线节奏，或一键写入新规矩验证专属记忆隔离。',
    },
  ];
}

export const showcaseStepsByLocale: Record<UiLocale, readonly ShowcaseStepSpec[]> = {
  zh: [
    {
      id: 'context',
      index: '01',
      name: '双事项多线协同',
      compactName: '双事项多线协同',
      shortName: '双事项协同',
      principle: '研发与调研推广双事项并存，跨设备 @ 零粘贴直取上下文，工作区工具按需呈现。',
      actionHint:
        '点左侧双事项头部展开各自专属记忆，或点消息内 @ 芯片跨机预览、点「工具 ⌄」看文件与实时预览。',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: '并行复核与拍板',
      compactName: '并行复核与拍板',
      shortName: '并行拍板',
      principle: '主控并行推进多条子线、自动省额降档并交叉复核，一键写入专属记忆立即生效。',
      actionHint:
        '点上方一键芯片写入新规矩后切到「Q1 竞品与推广」核对记忆隔离，或点 A / B / C 一键拍板。',
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_A_LEAD_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: '一句话代配插件',
      compactName: '一句话代配插件',
      shortName: '一句话代配',
      principle: '用大白话让主控代配插件与定时巡检，告别繁琐表单墙，按需查看跨机用量与通道。',
      actionHint:
        '在「插件管理」与「定时任务」直接体验一句话代配，在「更多 → 用量」和「通道」查看统计与默认网关。',
      targetView: 'plugins',
    },
    {
      id: 'custom-plugin',
      index: '04',
      name: '自写插件魔改',
      compactName: '自写插件魔改',
      shortName: '自写插件',
      principle: '25 行自写插件热插拔改样式、改交互、改功能；关闭瞬间还原纯净原貌且保留数据。',
      actionHint:
        '点顶部开关热挂载 pier-plugin-retro-wall，把助手结论一键收入右侧复盘墙并查看真实源码。',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
      explicitActive: true,
    },
    {
      id: 'overview',
      index: '05',
      name: '总览',
      compactName: '总览',
      shortName: '总览',
      principle: '刚来的时候你甚至看不到它，不用担心要学一堆新概念；它会在需要的时候出现。',
      actionHint: '两个事项都在等你拍板：点浮现的「打开总览」，一键或一句话把两张卡一起拍完。',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
      explicitActive: true,
    },
  ],
  en: [
    {
      id: 'context',
      index: '01',
      name: 'Dual-Matter Collaboration',
      compactName: 'Dual-Matter',
      shortName: 'Dual-Matter',
      principle:
        'Run engineering and launch research side by side with isolated memories and zero-paste cross-device @ mentions.',
      actionHint:
        'Expand each Matter’s memory drawer in the sidebar, click an @ chip to preview across devices, or open Tools ⌄.',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: 'Parallel Review & Decisions',
      compactName: 'Parallel & Decide',
      shortName: 'Decide',
      principle:
        'Dispatch parallel tracks with smart quota savings, write live rules scoped to one Matter, and sign off in one click.',
      actionHint:
        'Apply a live rule chip above, switch to Q1 Research GTM to verify isolation, or pick A / B / C to decide.',
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_A_LEAD_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: 'One-Line Plugin Setup',
      compactName: '1-Line Assist',
      shortName: '1-Line Assist',
      principle:
        'Describe automations and plugin setups in plain language instead of filling complex form walls.',
      actionHint:
        'Try one-line setup in Plugins & Cron, then check cross-device Usage under More or default Gateways.',
      targetView: 'plugins',
    },
    {
      id: 'custom-plugin',
      index: '04',
      name: 'Custom Plugin Hot-Swap',
      compactName: 'Custom Plugin',
      shortName: 'Plugin',
      principle:
        'Hot-swap theme, bubble pills, message actions, and side pane tabs in ~25 lines — disable anytime to restore pure UI while keeping saved cards.',
      actionHint:
        'Toggle pier-plugin-retro-wall above to pin assistant takeaways into the Retro Wall, export Markdown, and inspect the ~25-line source.',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
      explicitActive: true,
    },
    {
      id: 'overview',
      index: '05',
      name: 'Overview',
      compactName: 'Overview',
      shortName: 'Overview',
      principle:
        "You won't even see it on day one—no extra concepts to learn. It simply shows up when you need it.",
      actionHint:
        'Two Matters are waiting on you: click the Open Overview hint, then clear both cards with one tap each or one line.',
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
      explicitActive: true,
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
    version: '0.16.12',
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
      name: isEn ? 'Weekday Launch Health Check' : '工作日发布健康巡检',
      kind: 'cron',
      schedule: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      targetDevice: isEn ? 'Linux Devbox' : 'Linux 开发机',
      targetAgent: 'Claude Code',
      prompt: isEn
        ? 'Run `pnpm verify:launch` and summarize any slow pages or failed checks.'
        : '执行 `pnpm verify:launch` 并汇总慢页面与异常检查项。',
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
      targetDevice: isEn ? 'QA Node' : '压测节点',
      targetAgent: 'Agy CLI',
      prompt: isEn
        ? 'Verify paired device connections and alert if any queue backlog exceeds 5 items.'
        : '核查配对设备在线状态与任务积压，超过 5 条立即提醒。',
      enabled: true,
      lastStatus: 'succeeded',
      lastRunAt: isEn ? '12m ago' : '12 分钟前',
      nextRunAt: isEn ? 'In 18m' : '18 分钟后',
    },
    {
      id: 'once-canary-verify',
      name: isEn ? 'Canary 25% Rollout Verification (One-shot)' : '灰度 25% 放量复核（一次性触发）',
      kind: 'once',
      schedule: '2026-12-23 14:30',
      timezone: 'Asia/Shanghai',
      targetDevice: isEn ? 'Mac Workstation' : 'Mac 工作站',
      targetAgent: 'Codex',
      prompt: isEn
        ? 'Wake up coordinator session 30 minutes after canary rollout to confirm clean metrics.'
        : '灰度放量 30 分钟后自动唤醒主控会话，复核首屏加载与错误率。',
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
        { name: isEn ? 'QA Node' : '压测节点', sessions: 14, tokens: '5.8M', sharePct: 13 },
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
      { name: isEn ? 'QA Node' : '压测节点', sessions: 4, tokens: '1.5M', sharePct: 13 },
    ],
  };
}
