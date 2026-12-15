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
    label: '样板间 · 跨设备上下文直供（Mac Codex ↔ 开发机 Agy）',
    title: '跨设备 @ 会话传递上下文与多端协同工作台',
    eyebrow: 'Cross-Device Context Handoff · Mac Codex ↔ Linux Devbox Agy App',
    goal: '在 Mac 的 Codex 会话里直接 @ 开发机上的 Agy App 排查会话传递上下文，零复制粘贴接力修 Bug，同时支持注意力分流、HTML 交互看板与断线补读。',
    action: '跨设备接力验证修复',
    task: '请结合开发机 Agy 会话定位的流式刷新根因，汇总修复结果与压测对比。',
    report:
      '已承接开发机 Agy App 会话上下文并完成修复验证：支付回调流式输出的帧缓冲已改为按块即时 flush，P99 首字节延迟从 74ms 降至 42ms，千级会话压测与断线重连回归全部通过。',
  },
  mesh: {
    id: 'mesh',
    label: '样板间 · 全会话网状协作（All-to-All Mesh）',
    title: '跨设备全会话互查与多模型 Review 网络',
    eyebrow: 'Mesh Collaboration · All-to-All Discovery, Read & Cross-Review',
    goal: '打破孤立会话：让分散在多台设备、不同模型运行时上的会话互相检索上下文、传递截图并交叉评审，汇总超集结论。',
    action: '发起跨模型交叉 Review',
    task: '请读取 Mac 交互会话和 Linux 压测会话的最新上下文，发起交叉 Review 并汇总超集结论。',
    report:
      '已完成跨设备全网上下文互查与多模型交叉 Review：Mac 端交互变更与本机接口契约一致，Linux 压测确认 P99 延迟下降 42%，安全审校节点已复核幂等键边界无回归。',
  },
} as const;

export const demoScenariosEn: Record<DemoScenarioId, DemoScenarioSpec> = {
  context: {
    id: 'context',
    label: 'Showcase · Cross-Device @Context Handoff (Mac Codex ↔ Linux Agy)',
    title: 'Cross-Device @Session Context Handoff & Multi-Device Console',
    eyebrow: 'Cross-Device Context Handoff · Mac Codex ↔ Linux Devbox Agy App',
    goal: 'Type @ inside a Mac Codex session to pass live context from a Linux devbox Agy App investigation — zero copy-paste, with focused triage, QuickJS HTML dashboard, and SSE resync.',
    action: 'Verify Cross-Device Fix',
    task: 'Using the streaming flush root cause found in the Linux devbox Agy session, summarize the fix and P99 benchmark comparison.',
    report:
      'Verified fix using context from the Linux Devbox Agy App session: payment callback streaming now flushes per chunk immediately, reducing P99 TTFB latency from 74 ms to 42 ms (-42%), with 1,000+ session load tests and SSE resync passing.',
  },
  mesh: {
    id: 'mesh',
    label: 'Showcase · All-to-All Mesh Collaboration',
    title: 'Cross-Device Peer Discovery & Multi-Model Review Mesh',
    eyebrow: 'Mesh Collaboration · All-to-All Discovery, Read & Cross-Review',
    goal: 'Break session silos: let sessions across machines and runtimes query context, share local screenshots, and run cross-model reviews.',
    action: 'Trigger Cross-Model Review',
    task: 'Read the latest context from the Mac UI session and Linux load-test session, then run a cross-model review.',
    report:
      'Completed cross-device mesh review: Mac UI changes match the gateway contract, Linux load tests confirm P99 latency dropped 42%, and the read-only security reviewer verified idempotency boundaries with zero regressions.',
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
