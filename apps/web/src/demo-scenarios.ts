import type { UiLocale } from './i18n.tsx';

export interface DemoScenarioSpec {
  id: DemoScenarioId;
  label: string;
  title: string;
  eyebrow: string;
  goal: string;
  action: string;
  task: string;
  report: string;
}

export const demoScenarios = {
  context: {
    id: 'context',
    label: '样板间 · 跨设备上下文直供与工作台（v0.11）',
    title: '跨设备 @ 会话传递上下文与多端协同工作台',
    eyebrow: 'Cross-Device Context Handoff · Mac Codex ↔ Linux Devbox Agy App',
    goal: '在 Mac 的 Codex 会话里直接 @ 开发机上的 Agy App 排查会话传递上下文，零复制粘贴接力修 Bug，同时体验右侧工作台工具、多段直显、插件中心与默认网关。',
    action: '跨设备接力验证修复',
    task: '请结合开发机 Agy 会话定位的流式刷新根因，汇总修复结果与压测对比。',
    report:
      '已承接开发机 Agy App 会话上下文并完成修复验证：支付回调流式输出的帧缓冲已改为按块即时 flush，P99 首字节延迟从 74ms 降至 42ms，千级会话压测与断线重连回归全部通过。',
  },
} as const;

export const demoScenariosEn: Record<DemoScenarioId, DemoScenarioSpec> = {
  context: {
    id: 'context',
    label: 'Showcase · Cross-Device @Context & Workbench (v0.11)',
    title: 'Cross-Device @Session Context Handoff & Multi-Device Console',
    eyebrow: 'Cross-Device Context Handoff · Mac Codex ↔ Linux Devbox Agy App',
    goal: 'Type @ inside a Mac Codex session to pass live context from a Linux devbox Agy App investigation — plus side workbench tools, multi-reply timelines, plugins, Cron, Usage & default gateways.',
    action: 'Verify Cross-Device Fix',
    task: 'Using the streaming flush root cause found in the Linux devbox Agy session, summarize the fix and P99 benchmark comparison.',
    report:
      'Verified fix using context from the Linux Devbox Agy App session: payment callback streaming now flushes per chunk immediately, reducing P99 TTFB latency from 74 ms to 42 ms (-42%), with 1,000+ session load tests and SSE resync passing.',
  },
};

export type DemoScenarioId = keyof typeof demoScenarios;

export function getDemoScenario(id: DemoScenarioId, locale: UiLocale = 'zh'): DemoScenarioSpec {
  return locale === 'en' ? demoScenariosEn[id] : demoScenarios[id];
}

export const demoScenarioOptions = Object.values(demoScenarios).map(({ id, label }) => ({
  id: id as DemoScenarioId,
  label,
}));
