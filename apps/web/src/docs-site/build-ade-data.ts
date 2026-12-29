import type { IconName } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocSlug } from './catalog.ts';

export type LandingPerspective = 'use' | 'build';
export type MorphModeId = 'workbench' | 'kanban' | 'world';
export type BuildPathId = 'workspace-view' | 'plugin-v1' | 'embed-sdk';
export type EmbedFramework = 'react' | 'vue';
export type MorphSessionStatus = 'working' | 'waiting' | 'done';

export interface MorphSessionItem {
  id: string;
  matterId: 'starlight' | 'settlement' | 'loadtest';
  matterTitle: Record<UiLocale, string>;
  title: Record<UiLocale, string>;
  status: MorphSessionStatus;
  stageLabel: Record<UiLocale, string>;
  runtime: 'Codex' | 'Claude Code' | 'Agy';
  device: string;
  isCoordinator: boolean;
  updatedAgo: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  approvalDetail?: {
    command: string;
    diffSummary: Record<UiLocale, string>;
    promptHint: Record<UiLocale, string>;
    approvedReply: Record<UiLocale, string>;
    followUpReply: Record<UiLocale, string>;
  };
}

export interface SubstratePillar {
  id: string;
  icon: IconName;
  title: Record<UiLocale, string>;
  body: Record<UiLocale, string>;
}

export interface BuildPathTab {
  id: BuildPathId;
  badge: Record<UiLocale, string>;
  label: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  docSlug: DocSlug;
  docLabel: Record<UiLocale, string>;
  code?: Record<UiLocale, string>;
  frameworkCode?: Record<EmbedFramework, string>;
}

export const PERSPECTIVE_TABS: ReadonlyArray<{
  id: LandingPerspective;
  label: Record<UiLocale, string>;
  shortLabel: Record<UiLocale, string>;
}> = [
  {
    id: 'use',
    label: {
      zh: '开箱即用 · 多 Agent 事项工作台',
      en: 'Use Out-of-the-Box · Multi-Agent Workbench',
    },
    shortLabel: {
      zh: '开箱即用 · 事项工作台',
      en: 'Out-of-the-Box Workbench',
    },
  },
  {
    id: 'build',
    label: {
      zh: '造你的 ADE · 开放插件与嵌入底座',
      en: 'Build Your Own ADE · Open Substrate & SDK',
    },
    shortLabel: {
      zh: '造你的 ADE · 插件与底座',
      en: 'Build Your Own ADE',
    },
  },
];

export const MORPH_TABS: ReadonlyArray<{
  id: MorphModeId;
  num: string;
  label: Record<UiLocale, string>;
}> = [
  {
    id: 'workbench',
    num: '01',
    label: { zh: '默认两栏工作台', en: 'Default Workbench' },
  },
  {
    id: 'kanban',
    num: '02',
    label: { zh: '极简三列指挥看板 ADE', en: '3-Column Kanban ADE' },
  },
  {
    id: 'world',
    num: '03',
    label: { zh: '2.5D 趣味世界 Demo（Pier World）', en: '2.5D World Demo (Pier World)' },
  },
];

export const MORPH_SESSIONS: readonly MorphSessionItem[] = [
  {
    id: 'starlight-lead',
    matterId: 'starlight',
    matterTitle: { zh: '星海网关优化', en: 'Starlight Gateway' },
    title: { zh: '星海网关 v2 · 主控', en: 'Starlight Gateway v2 · Lead' },
    status: 'working',
    stageLabel: { zh: '编写中 · 落地限流中间件', en: 'Coding · rate-limit middleware' },
    runtime: 'Codex',
    device: 'devbox-01',
    isCoordinator: true,
    updatedAgo: { zh: '刚刚', en: 'just now' },
    summary: {
      zh: '正在并行调度限流与熔断两条子链路，已同步共享记忆给子会话。',
      en: 'Coordinating rate-limit and circuit-breaker tracks with shared memory synced.',
    },
  },
  {
    id: 'settlement-worker',
    matterId: 'settlement',
    matterTitle: { zh: '结算对账重构', en: 'Settlement Recon' },
    title: { zh: '对账幂等回归 · 验证子会话', en: 'Idempotent Recon · Verify Child' },
    status: 'working',
    stageLabel: { zh: '验证中 · 串行跑回归用例', en: 'Verifying · serial regression suite' },
    runtime: 'Claude Code',
    device: 'macbook-pro',
    isCoordinator: false,
    updatedAgo: { zh: '1 分钟前', en: '1m ago' },
    summary: {
      zh: '正在执行 48 条幂等边界单测，当前 44/48 通过，0 失败。',
      en: 'Running 48 idempotency edge tests — 44/48 passed, 0 failures.',
    },
  },
  {
    id: 'starlight-approval',
    matterId: 'starlight',
    matterTitle: { zh: '星海网关优化', en: 'Starlight Gateway' },
    title: { zh: '熔断阈值调整 · 待拍板', en: 'Circuit Threshold · Approval' },
    status: 'waiting',
    stageLabel: { zh: '待审批 · 更新网关熔断阈值', en: 'Waiting · update breaker policy' },
    runtime: 'Agy',
    device: 'devbox-01',
    isCoordinator: false,
    updatedAgo: { zh: '2 分钟前', en: '2m ago' },
    summary: {
      zh: '建议将上游超时重试上限从 5 次收紧至 2 次并开启半开探测，等待确认。',
      en: 'Proposes tightening upstream retries from 5 to 2 with half-open probing — awaiting approval.',
    },
    approvalDetail: {
      command: 'apply_patch gateway/circuit-breaker.ts && pnpm test -- circuit-breaker',
      diffSummary: {
        zh: '变更范围：gateway/circuit-breaker.ts（+18 / -6），已通过静态类型检查，需确认是否按新阈值跑回归并提交本地 commit。',
        en: 'Scope: gateway/circuit-breaker.ts (+18 / -6), typecheck green. Confirm running regression and committing locally.',
      },
      promptHint: {
        zh: '保留半开探测，同时补充超时指标单测。',
        en: 'Keep half-open probing and add a timeout-metric unit test.',
      },
      approvedReply: {
        zh: '已批准执行：子会话恢复运行，正在执行 circuit-breaker 回归测试。',
        en: 'Approved: child session resumed and is running the circuit-breaker regression.',
      },
      followUpReply: {
        zh: '已追加指令并放行：将同步补齐超时指标单测后回报主控。',
        en: 'Follow-up sent & approved: adding timeout-metric test before reporting back.',
      },
    },
  },
  {
    id: 'loadtest-lead',
    matterId: 'loadtest',
    matterTitle: { zh: '大促压测治理', en: 'Load-Test Hardening' },
    title: { zh: '大促压测治理 · 主控', en: 'Load-Test Hardening · Lead' },
    status: 'done',
    stageLabel: { zh: '已完成 · P99 降至 84ms', en: 'Done · P99 down to 84ms' },
    runtime: 'Codex',
    device: 'devbox-02',
    isCoordinator: true,
    updatedAgo: { zh: '18 分钟前', en: '18m ago' },
    summary: {
      zh: '连接池抖动根因已定位修复，P99 从 310ms 降至 84ms，报告已落盘。',
      en: 'Fixed pool contention spike; P99 dropped from 310ms to 84ms with report archived.',
    },
  },
  {
    id: 'settlement-diff',
    matterId: 'settlement',
    matterTitle: { zh: '结算对账重构', en: 'Settlement Recon' },
    title: { zh: '差异账单修复 · PR 准备', en: 'Ledger Diff Fix · PR Ready' },
    status: 'done',
    stageLabel: { zh: '已完成 · 本地提交已就绪', en: 'Done · local commit ready' },
    runtime: 'Claude Code',
    device: 'macbook-pro',
    isCoordinator: false,
    updatedAgo: { zh: '32 分钟前', en: '32m ago' },
    summary: {
      zh: '已收敛历史对账差异脚本并补齐 12 条回归断言，等待主控合并验收。',
      en: 'Consolidated ledger reconciliation patch with 12 regression assertions ready for review.',
    },
  },
];

export const CONTRACT_PRIMITIVES: readonly string[] = [
  'ctx.createSdkClient()',
  'ctx.onEvent()',
  '/api/sessions/topology',
  'read/writePluginState',
  '--pier-hud-*',
  '<PierSessionOverlay />',
];

export const SUBSTRATE_PILLARS: readonly SubstratePillar[] = [
  {
    id: 'multi-runtime',
    icon: 'device',
    title: {
      zh: '统一多运行时与跨机联邦',
      en: 'Unified Runtimes & Multi-Device Mesh',
    },
    body: {
      zh: 'Codex / Claude Code / Agy / ACP 原生会话无损接入，绝不改动 ~/.codex / ~/.claude。',
      en: 'Lossless native takeover for Codex, Claude Code, Agy & ACP without mutating ~/.codex or ~/.claude.',
    },
  },
  {
    id: 'sse-events',
    icon: 'activity',
    title: {
      zh: '外置控制面与实时 SSE 事件流',
      en: 'External Control Plane & Live SSE Stream',
    },
    body: {
      zh: 'ctx.onEvent() 实时区分调研 / 编写 / 验证 / 待审批阶段，零轮询不稀释模型上下文。',
      en: 'ctx.onEvent() streams research, coding, verification & approval states live — zero polling, zero prompt bloat.',
    },
  },
  {
    id: 'topology-cursors',
    icon: 'network',
    title: {
      zh: '事项拓扑与跨端已读游标',
      en: 'Matter Topology & Cross-View Read Cursors',
    },
    body: {
      zh: '/api/sessions/topology 与 /api/sessions/read-cursors 打通侧栏、主工作台与全屏自定义插件。',
      en: '/api/sessions/topology and /api/sessions/read-cursors stay in sync across sidebar, workbench & custom full-screen plugins.',
    },
  },
  {
    id: 'plugin-state',
    icon: 'archive',
    title: {
      zh: '免建库 64KB 持久化存档',
      en: 'Zero-DB 64KB Persistent Plugin State',
    },
    body: {
      zh: 'GET/PUT /api/plugins/:id/state 按主体隔离存储 + expectedRevision 409 乐观锁冲突保护。',
      en: 'Principal-scoped GET/PUT /api/plugins/:id/state with expectedRevision 409 optimistic locking out of the box.',
    },
  },
  {
    id: 'hud-overlays',
    icon: 'layers',
    title: {
      zh: '全套开箱 HUD 与对话浮层',
      en: 'Turnkey HUD & Native Session Overlays',
    },
    body: {
      zh: 'React 19 & Vue 3 对称导出 <PierSessionEmbed />、<PierSessionOverlay />、PierAttentionList、PierDevicesPanel、PierForkDialog 等，不用重写聊天与审批 UI。',
      en: 'Symmetric React 19 & Vue 3 exports — <PierSessionEmbed />, <PierSessionOverlay />, PierAttentionList, PierDevicesPanel & PierForkDialog — no chat UI rewrite.',
    },
  },
  {
    id: 'hud-tokens',
    icon: 'sparkles',
    title: {
      zh: '--pier-hud-* 统一换肤变量',
      en: '--pier-hud-* Theme Tokens & Back Stack',
    },
    body: {
      zh: '一套语义变量自动适配亮暗双色与移动端手势返回栈（ctx.pushOverlayLayer）。',
      en: 'One semantic token set adapts automatically to light/dark themes and mobile gesture back stacks via ctx.pushOverlayLayer.',
    },
  },
];

export const BUILD_PATH_TABS: readonly BuildPathTab[] = [
  {
    id: 'workspace-view',
    badge: { zh: '最轻 · 0 行后端', en: 'Lightest · 0 Backend' },
    label: {
      zh: '1. 纯前端 WorkspaceView 插件（5 文件）',
      en: '1. Pure-Frontend WorkspaceView (5 Files)',
    },
    summary: {
      zh: '一条脚手架命令生成 5 文件纯前端插件，直接接管全屏主视图，复现看板、大屏或任意交互形态。',
      en: 'Scaffold a 5-file pure-frontend plugin in one command and mount a custom full-screen ADE over the live substrate.',
    },
    docSlug: 'plugins',
    docLabel: { zh: '阅读插件开发文档 →', en: 'Read Plugin Guide →' },
    code: {
      zh: `# 1. 一键生成 5 文件纯前端 WorkspaceView 模板
pier plugin init ./my-ade --template workspace-view

// 2. web.tsx — 订阅实时事件 + 复用原生对话与审批浮层
import { PierSessionOverlay } from '@ai-pier/react/workbench';

export function mountWorkspaceView(ctx) {
  const sdk = ctx.createSdkClient();
  const stop = ctx.onEvent((ev) => refreshBoard(ev));
  return { unmount: stop, render: () => <KanbanBoard sdk={sdk} Overlay={PierSessionOverlay} /> };
}`,
      en: `# 1. Scaffold a 5-file pure-frontend WorkspaceView starter
pier plugin init ./my-ade --template workspace-view

// 2. web.tsx — subscribe to live SSE events & reuse native overlay
import { PierSessionOverlay } from '@ai-pier/react/workbench';

export function mountWorkspaceView(ctx) {
  const sdk = ctx.createSdkClient();
  const stop = ctx.onEvent((ev) => refreshBoard(ev));
  return { unmount: stop, render: () => <KanbanBoard sdk={sdk} Overlay={PierSessionOverlay} /> };
}`,
    },
  },
  {
    id: 'plugin-v1',
    badge: { zh: '能力扩展 · 全栈', en: 'Full-Stack Extension' },
    label: {
      zh: '2. 标准 PierPlugin v1 能力扩展',
      en: '2. Standard PierPlugin v1 Extension',
    },
    summary: {
      zh: '在保留默认工作台的同时，向「工具 ⌄」侧栏、消息快捷动作或外部通知通道挂载自定义模块。',
      en: 'Keep the default workbench while mounting custom side-pane tools, message quick actions, or external bridges.',
    },
    docSlug: 'plugins',
    docLabel: { zh: '查看 PierPlugin v1 规范 →', en: 'Explore PierPlugin v1 Spec →' },
    code: {
      zh: `// index.js — PierPlugin v1 清单与按主体隔离存档
export default {
  apiVersion: 1,
  id: 'my-team-ade',
  displayName: 'Team ADE Tools',
  webEntry: './dist/web.js',
  contributes: {
    workspaceViews: [{ id: 'kanban', label: 'Command Board' }],
    sidePanels: [{ id: 'metrics', label: 'Live Telemetry' }],
    composerActions: [{ id: 'verify', label: 'Run Gate' }],
  },
};`,
      en: `// index.js — PierPlugin v1 manifest with principal-scoped state
export default {
  apiVersion: 1,
  id: 'my-team-ade',
  displayName: 'Team ADE Tools',
  webEntry: './dist/web.js',
  contributes: {
    workspaceViews: [{ id: 'kanban', label: 'Command Board' }],
    sidePanels: [{ id: 'metrics', label: 'Live Telemetry' }],
    composerActions: [{ id: 'verify', label: 'Run Gate' }],
  },
};`,
    },
  },
  {
    id: 'embed-sdk',
    badge: { zh: '平台嵌入 · React / Vue', en: 'Embed · React 19 / Vue 3' },
    label: {
      zh: '3. 嵌入现有 React 19 / Vue 3 平台',
      en: '3. Embed in React 19 / Vue 3 Apps',
    },
    summary: {
      zh: '无需重写对话流与审批卡片，几行组件即可将多机 Agent 会话与待拍板队列嵌进你的内部研发平台。',
      en: 'Drop multi-device sessions and approval queues straight into your existing portal in a few lines — no chat rewrite.',
    },
    docSlug: 'architecture',
    docLabel: { zh: '查看 React / Vue 嵌入指南 →', en: 'Read React / Vue Embed Guide →' },
    frameworkCode: {
      react: `import '@ai-pier/react/styles.css';
import { createPierClient } from '@ai-pier/sdk';
import { PierAttentionList, PierSessionEmbed } from '@ai-pier/react';

const client = createPierClient({ baseUrl: '/pier-api' });

export function DevPortalAde({ sessionId }: { sessionId: string }) {
  return (
    <div className="portal-grid">
      <PierAttentionList client={client} onSelect={(s) => openThread(s.id)} />
      <PierSessionEmbed client={client} sessionId={sessionId} onOpenFile={openInEditor} />
    </div>
  );
}`,
      vue: `<script setup lang="ts">
import '@ai-pier/vue/styles.css';
import { createPierClient } from '@ai-pier/sdk';
import { PierAttentionList, PierSessionEmbed } from '@ai-pier/vue';

const client = createPierClient({ baseUrl: '/pier-api' });
defineProps<{ sessionId: string }>();
</script>

<template>
  <div class="portal-grid">
    <PierAttentionList :client="client" @select="(s) => openThread(s.id)" />
    <PierSessionEmbed :client="client" :session-id="sessionId" @open-file="openInEditor" />
  </div>
</template>`,
    },
  },
];

export function buildAiPrompt(locale: UiLocale, siteOrigin: string, base: string): string {
  const pluginsDocUrl = `${siteOrigin}${base}docs/plugins.md`;
  return locale === 'en'
    ? `Read the 5-file pure-frontend WorkspaceView starter from ${pluginsDocUrl}, scaffold a local "Minimal 3-Column Kanban ADE" plugin (Working / Waiting / Done Today) reusing live SSE events, cross-view read cursors, and <PierSessionOverlay />, build it, install it locally, and restart Pier so I can open it.`
    : `先读取 ${pluginsDocUrl} 中的 5 文件纯前端 WorkspaceView 模板，在本地帮我新建一个「极简三列指挥看板 ADE」插件（干活中 / 待拍板 / 今日已完工），复用底座实时事件流、跨端已读与原生对话浮层，构建完装到本地并重启工作台生效。`;
}
