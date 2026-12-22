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
  zh: '与 v0.16 生产工作台 1:1 对齐：体验①通用跨事项零 Git 噪音、②手机 4 线并行 + 跨家族 Review + 智能路由、③AI 原生 <PierAssistBar /> 一句话代配。',
  en: 'Aligned 1:1 with v0.16 — try (1) non-Git general Matters, (2) 4-track parallel dev + cross-family review + smart routing, and (3) AI-native <PierAssistBar />.',
};

export function createShowcaseLeadSessionMeta(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    id: SHOWCASE_MATTER_LEAD_SESSION_ID,
    title: isEn
      ? 'v0.16 Release & Gateway Reliability · Coordinator'
      : 'v0.16 发布与支付网关专项 · 事项主控',
    intro: isEn
      ? 'Coordinating 4 parallel tracks across Mac and Linux with smart effort routing, cross-family review, and one-click decision escalation.'
      : '统筹 4 线跨设备并行、智能路由拦截 xhigh、跨家族复核与发布拍板。',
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
        ? 'Coordinate 4 parallel tracks for v0.16 release across Mac and Linux: guard child sessions from inheriting xhigh, run cross-family review, and report staged results.'
        : '统筹 v0.16 稳定性与发布 4 线并行：串联 Mac 与 Linux 开发机定位修复、智能路由阻断子会话继承 xhigh、异构模型交叉复核并分段汇报结论。',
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
        ? '**Stage 1 · Root Cause Confirmed & 4-Track Smart Dispatch**\n\nPulled the 64KB chunk buffer root cause from Linux Devbox Agy App and dispatched 4 parallel tracks. `route_recommend` blocked 3 routine sub-tasks from inheriting parent `xhigh` (`medium`/`high` assigned), avoiding 2.83× turn duration.'
        : '**阶段一 · 根因确认与跨设备派发（智能路由已护盘）**\n\n已读取 Linux 开发机 Agy App 定位的 64KB 流式缓冲根因并派发 4 条并行线；`route_recommend` 自动阻断 3 条常规子任务隐式继承主控 `xhigh`（按复杂度分配 `medium`/`high`），随后拉起异构模型做只读交叉复核。',
    },
    {
      id: sessionId + '-c2',
      sourceMessageId: sessionId + '-comm-2',
      role: 'assistant',
      phase: 'commentary',
      at: atOffset(-160_000),
      text: isEn
        ? 'Cross-family review and 1,005-session load test finished; verifying error budget before escalating rollout strategy.'
        : '收到跨家族复核与压测节点完成通知，正在核验 1,005 并发会话错误率与延迟分布。',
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
        command: { text: 'pier matter note "P99 74ms -> 42ms, 3x xhigh blocked, 0 errors"' },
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
        ? '**Stage 2 · Cross-Family Review & Regression Passed · Ready for Decision**\n\nAll 1,005 concurrent sessions passed with P99 TTFB reduced from `74ms` to `42ms` (`-43%`) and zero dropped SSE frames. Please pick option **A / B / C** on the Decision Card above to proceed.'
        : '**阶段二 · 压测回归全绿 · 跨家族复核待拍板**\n\n千级并发压测已通过，P99 首字节延迟从 `74ms` 降至 `42ms`（下降 `43%`），断线补读零丢帧。请直接在上方**待拍板决策卡**点击 **A / B / C** 拍板下一步灰度策略。',
    },
  ];
}

export const showcaseStepsByLocale: Record<UiLocale, readonly ShowcaseStepSpec[]> = {
  zh: [
    {
      id: 'context',
      index: '01',
      name: '通用跨事项零 Git 噪音与 @ 上下文',
      principle: '「非代码目录自动隐藏 Git 噪音，跨机 @ 零粘贴续聊 + 工具 ⌄ 文件/预览/终端/屏幕」',
      problem:
        '不止写代码：研发与非代码调研/发布备忘同台协同。切到左侧「本地发布备忘（非 Git 目录）」可见 Git 工具通过 watchVisibility 自动隐藏，点 @ 芯片穿透预览跨设备上下文。',
      guideSteps: [
        '切到左侧「本地发布备忘（非 Git 目录）」并点顶栏「工具 ⌄」，观察 Git 自动隐藏、零代码噪音',
        '回到研发会话点消息中的 @排查支付回调超时与堆栈定位 穿透预览，或在输入框敲 @ 跨设备引用',
        '点顶栏「工具 ⌄」演练跨机文件 / Git Diff / 终端 / 预览（选中元素回传草稿）/ 远程桌面',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: '4 线并行、跨家族 Review 与智能路由',
      principle: '「手机 2 KB 秒开并发派 4 线，阻断子任务继承 xhigh，跨家族复核 A/B/C 一键拍板」',
      problem:
        '主控非阻塞派发 4 条并发线并由 route_recommend 阻断隐式 xhigh 继承；异构模型交叉复核后通过待拍板决策卡呈现可展开理由，同轮多段正式回复按阶段直显。',
      guideSteps: [
        '点击上方待拍板决策卡的「展开详细理由」或直接点击 A / B / C 按钮一键拍板',
        '向下滚动查看同一 turn 内智能路由护盘与两段独立直显的正式回复',
        '在左侧事项栏切换「主控视角」快速聚焦核心主控线程',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_LEAD_SESSION_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: 'AI 原生 <PierAssistBar /> 一句话代配',
      principle: '「零表单墙一句话代配插件与定时任务，10 大官方插件、跨机共享额度与默认网关」',
      problem:
        '左栏与 v0.16 生产工作台 1:1 对齐：在「插件管理」和「定时任务」顶部直接体验 <PierAssistBar /> 一句话代配，左下「更多 → 用量」看跨机用量，「通道」星标默认网关。',
      guideSteps: [
        '在插件管理页浏览 10 大官方插件与纯 CLI 插件「已启用 · CLI / Skill」状态，可交互切换安装',
        '点左栏「定时任务」直接用顶部 <PierAssistBar /> 一句话代配新巡检任务，体验零表单墙',
        '点左下「更多 → 用量」查看跨设备多通道 Token 统计，点「通道」星标默认网关',
      ],
      targetView: 'plugins',
    },
  ],
  en: [
    {
      id: 'context',
      index: '01',
      name: 'General Non-Git Matters & @Context',
      principle:
        '“Auto-hide Git outside repos, pull cross-device @context with zero paste, and open Tools ⌄”',
      problem:
        'Beyond code-only tools: run engineering and non-Git release docs side by side. Switch to “Scratch Release Notes (Non-Git Dir)” to see Git auto-hide via watchVisibility().',
      guideSteps: [
        'Switch to “Scratch Release Notes (Non-Git Dir)” in the sidebar and open Tools ⌄ to see Git auto-hide',
        'Click @Investigate Payment Callback Timeout to slide open the Linux devbox thread, or type @ to mention',
        'Open Tools ⌄ in the session header to try Files, Git Diff, Terminal, Preview (element-to-draft) & Screen',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_PRIMARY_SESSION_ID,
    },
    {
      id: 'matters',
      index: '02',
      name: '4-Track Parallel, Cross-Family Review & Routing',
      principle:
        '“Dispatch 4 parallel tracks, block implicit xhigh inheritance, and decide A/B/C in one click”',
      problem:
        'Coordinator fans out 4 tracks while route_recommend prevents xhigh child inheritance. Resolve cross-family review findings via the A/B/C Decision Card and multi-reply timeline.',
      guideSteps: [
        'Expand the rationale on the Decision Card above or click option A / B / C to submit a decision',
        'Scroll the timeline to inspect smart-routing notes and two top-level formal replies in one turn',
        'Toggle Lead View in the left Matters block to focus strictly on coordinator threads',
      ],
      targetView: 'console',
      targetSessionId: SHOWCASE_MATTER_LEAD_SESSION_ID,
    },
    {
      id: 'ecosystem',
      index: '03',
      name: 'AI-Native <PierAssistBar /> & 10 Plugins',
      principle:
        '“Configure automations in 1 line via <PierAssistBar />, plus 10 plugins, Usage & default gateways”',
      problem:
        'Left rail matches production v0.16 1:1: try plain-language <PierAssistBar /> setup in Plugins & Cron, inspect cross-device Usage under More, and star per-protocol default gateways.',
      guideSteps: [
        'Inspect all official plugins plus the pure CLI plugin “Enabled · CLI / Skill” badge (toggle install)',
        'Open Cron in the left rail and use <PierAssistBar /> at the top to add a schedule in one sentence',
        'Open More → Usage for cross-device token stats, or Gateways to star default providers per wireApi',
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
