import type { SimulatorActiveNode, SimulatorScenario } from './matter-simulator-data.ts';
import {
  AI_NATIVE_OBSERVE_SCENARIO,
  MOBILE_PARALLEL_DEV_SCENARIO,
} from './matter-simulator-scenarios-extra.ts';

export function makeSimulatorNode(
  id: string,
  zh: string,
  en: string,
  badgeZh: string,
  badgeEn: string,
  status: SimulatorActiveNode['status'],
): SimulatorActiveNode {
  return { id, title: { zh, en }, badge: { zh: badgeZh, en: badgeEn }, status };
}

export const GENERAL_MATTER_SCENARIO: SimulatorScenario = {
  id: 'general_matter',
  tabLabel: { zh: '1. 通用跨事项（默认主打）', en: '1. General Matters (Default)' },
  title: {
    zh: '通用跨事项：不止写代码，研发 × 调研 × 文档同台推进',
    en: 'General Matters: Engineering × Research × Docs in One Flow',
  },
  subtitle: {
    zh: '父事项沉淀基线记忆，子事项零复制继承；非代码目录自动隐藏 Git 噪音，支持 .pdf / Markdown 预览回填与 Handover 2.0 换主控。',
    en: 'Inherited parent memory, auto-hidden Git outside repos, .pdf/Markdown artifact preview, and atomic Handover 2.0.',
  },
  badge: { zh: '非代码目录已自动隐藏 Git', en: 'Git Auto-Hidden Outside Repos' },
  defaultViewport: 'desktop',
  nonGitHiddenNote: {
    zh: '当前工作区为纯文档/调研目录，顶栏已通过 watchVisibility() 自动隐藏 Git 工具，零代码噪音。',
    en: 'Workspace is a non-Git research folder — Git auto-hides via watchVisibility() for zero noise.',
  },
  steps: [
    {
      id: 'gm-dispatch',
      label: { zh: '一句话拆 3 线', en: 'Split 3 Tracks' },
      headline: {
        zh: '《v0.16 发布总事项》主控 0 秒非阻塞拆出 3 条并行线',
        en: 'v0.16 Release Coordinator fans out 3 parallel tracks in 0s',
      },
      detail: {
        zh: '下发一句话目标后，主控立即委派「核心收尾」「竞品与推广子事项」「周报汇总」3 条线。子事项按需 Pull-first 继承父事项实测记忆，独立/非代码会话全程 0 冗余提示词注入。',
        en: 'From one prompt, the coordinator dispatches Release Finish, GTM & Research Sub-Matter, and Weekly Brief in parallel — inheriting verified parent memory pull-first with zero bloat.',
      },
      activeNodes: [
        makeSimulatorNode(
          'gm-parent',
          'v0.16 发布总事项 · 主控',
          'v0.16 Release · Coordinator',
          '非阻塞统筹',
          'Lead',
          'running',
        ),
        makeSimulatorNode(
          'gm-code',
          '核心收尾（Mac · Codex）',
          'Core Polish (Mac · Codex)',
          'Git 仓',
          'Git Repo',
          'running',
        ),
        makeSimulatorNode(
          'gm-promo',
          '竞品与推广子事项（非代码）',
          'GTM & Research (Non-Git)',
          '隐藏 Git',
          'No Git UI',
          'running',
        ),
        makeSimulatorNode(
          'gm-brief',
          '周报汇总（定时任务）',
          'Weekly Brief (Cron)',
          '继承记忆',
          'Memory',
          'idle',
        ),
      ],
      cta: {
        kind: 'next',
        label: {
          zh: '下一步：查看 @session 跨事项拉取 →',
          en: 'Next: Pull Context via @session →',
        },
        feedback: {
          zh: '3 条并行线已进入运行态，子事项自动读取父事项共享记忆。',
          en: 'All 3 tracks active; child matter inherited shared parent memory.',
        },
      },
      metrics: { manualSwitches: 4, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 0 },
    },
    {
      id: 'gm-mention',
      label: { zh: '@session 直供', en: '@session Pull' },
      headline: {
        zh: '推广子事项通过 @session 芯片直读父事项实测基准，零复制粘贴',
        en: 'Research sub-matter reads verified parent benchmarks via @session chip',
      },
      detail: {
        zh: '推广子事项并发起草定位矩阵与传播稿，点选模拟 @v0.16-压测基线 芯片即可穿透预览父事项一手数据（移动端 JS -54.5%、缓存命中 95.1%–96.7%），绝不手工搬运。',
        en: 'Click the simulated @v0.16-benchmark chip to pull first-party numbers (-54.5% mobile JS, 95.1%–96.7% cache hit) straight from the parent thread without copy-paste.',
      },
      activeNodes: [
        makeSimulatorNode(
          'gm-parent',
          'v0.16 发布总事项 · 主控',
          'v0.16 Release · Coordinator',
          '已共享基准',
          'Shared',
          'running',
        ),
        makeSimulatorNode(
          'gm-code',
          '核心收尾（Mac · Codex）',
          'Core Polish (Mac · Codex)',
          '回归通过',
          'Tests Green',
          'done',
        ),
        makeSimulatorNode(
          'gm-promo',
          '竞品与推广子事项（非代码）',
          'GTM & Research (Non-Git)',
          '@session 直供',
          '@session',
          'running',
        ),
        makeSimulatorNode(
          'gm-brief',
          '周报汇总（定时任务）',
          'Weekly Brief (Cron)',
          '汇总中',
          'Drafting',
          'running',
        ),
      ],
      cta: {
        kind: 'open_mention',
        label: { zh: '点击 @v0.16-压测基线 穿透预览', en: 'Open @v0.16-benchmark Chip' },
        feedback: {
          zh: '已穿透读取父事项实测数据：首屏同步 JS -54.5%、缓存读命中 95.1%–96.7%、丢事件 0。',
          en: 'Pulled parent metrics via @session: mobile sync JS -54.5%, cache hit 95.1%–96.7%, 0 dropped events.',
        },
      },
      metrics: { manualSwitches: 8, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 0 },
    },
    {
      id: 'gm-artifact',
      label: { zh: '产物预览回填', en: 'Artifact Preview' },
      headline: {
        zh: '点击 .pdf / Markdown 产物卡直接预览，并一键回填修订意见',
        en: 'Preview generated .pdf / Markdown report and send a revision note',
      },
      detail: {
        zh: '推广子事项产出《v0.16-strategy-a-positioning.pdf》与 Markdown 定稿。无需离开工作台或下载打开，点击报告卡安全沙箱预览并一键把一句修订意见回填主控。',
        en: 'Inspect v0.16-strategy-a-positioning.pdf and Markdown drafts inside the safe preview drawer, then send a one-click revision note back to the coordinator.',
      },
      activeNodes: [
        makeSimulatorNode(
          'gm-parent',
          'v0.16 发布总事项 · 主控',
          'v0.16 Release · Coordinator',
          '待审产物',
          'Reviewing',
          'needs_decision',
        ),
        makeSimulatorNode(
          'gm-code',
          '核心收尾（Mac · Codex）',
          'Core Polish (Mac · Codex)',
          '已交付',
          'Done',
          'done',
        ),
        makeSimulatorNode(
          'gm-promo',
          '竞品与推广子事项（非代码）',
          'GTM & Research (Non-Git)',
          '.pdf 产物就绪',
          '.pdf Ready',
          'needs_decision',
        ),
        makeSimulatorNode(
          'gm-brief',
          '周报汇总（定时任务）',
          'Weekly Brief (Cron)',
          '已就绪',
          'Ready',
          'done',
        ),
      ],
      cta: {
        kind: 'preview_artifact',
        label: {
          zh: '预览 .pdf / Markdown 报告并一键回填修订',
          en: 'Preview .pdf & Send Revision Note',
        },
        feedback: {
          zh: '已预览 v0.16-strategy-a-positioning.pdf 并回填：“首屏突出非代码通用事项，保留实测数据口径”。',
          en: 'Previewed v0.16-strategy-a-positioning.pdf and sent revision note directly into the coordinator.',
        },
      },
      metrics: { manualSwitches: 10, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 0 },
    },
    {
      id: 'gm-handover',
      label: { zh: '合批收口 · Handover', en: 'Batch & Handover' },
      headline: {
        zh: '合批 receipt 一次性收口（切窗口 12 → 0），支持 Handover 2.0 换主控',
        en: 'Batched receipt wrap-up (12 → 0 switches) + Handover 2.0',
      },
      detail: {
        zh: '3 条线结构化回执合批唤醒，主控统一收口，传统多开 12 次切窗口贴背景降为 0 次。若当前主控上下文过长，点下方彩蛋体验 Handover 2.0 原子交接与旧主控误派拦截。',
        en: 'All 3 receipts arrive in one batched wakeup (12 manual switches → 0). Context getting long? Trigger Handover 2.0 below to see atomic coordinator rebinding and stale-lead rejection.',
      },
      activeNodes: [
        makeSimulatorNode(
          'gm-parent',
          'v0.16 发布总事项 · 主控',
          'v0.16 Release · Coordinator',
          '合批已收口',
          'Batched',
          'done',
        ),
        makeSimulatorNode(
          'gm-code',
          '核心收尾（Mac · Codex）',
          'Core Polish (Mac · Codex)',
          'receipt 已收',
          'Done',
          'done',
        ),
        makeSimulatorNode(
          'gm-promo',
          '竞品与推广子事项（非代码）',
          'GTM & Research (Non-Git)',
          '定稿入库',
          'Done',
          'done',
        ),
        makeSimulatorNode(
          'gm-brief',
          '周报汇总（定时任务）',
          'Weekly Brief (Cron)',
          '周报已发',
          'Done',
          'done',
        ),
      ],
      cta: {
        kind: 'trigger_handover',
        label: { zh: '彩蛋：体验 Handover 2.0 换主控', en: 'Try Handover 2.0 Coordinator Swap' },
        feedback: {
          zh: '原子交接完成：在途托管单已改绑至新主控；旧主控再次尝试派发已被物理拦截（coordinator_handed_over）。',
          en: 'Atomic handover succeeded: live delegations rebound to new lead; stale lead dispatch rejected with coordinator_handed_over.',
        },
      },
      metrics: { manualSwitches: 12, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 0 },
    },
  ],
};

export const SIMULATOR_SCENARIOS: readonly SimulatorScenario[] = [
  GENERAL_MATTER_SCENARIO,
  MOBILE_PARALLEL_DEV_SCENARIO,
  AI_NATIVE_OBSERVE_SCENARIO,
];
