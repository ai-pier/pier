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
    label: '场景 1 · 通用多线工作流零 Git 噪音与 @ 上下文直供（v0.16）',
    title: '通用多线工作流协同（研发 × 调研 × 文档零 Git 噪音）',
    eyebrow: 'v0.16 General Orchestration · Non-Git Auto-Hide + Cross-Device @Context',
    goal: '在同一工作台并行推进研发收尾与非代码调研/文档会话：非 Git 目录自动隐藏 Git 噪音，通过跨设备 @session 零粘贴引用父会话上下文并预览本地报告产物。',
    action: '跨设备接力验证修复',
    task: '请结合开发机 Agy 会话定位的流式刷新根因，汇总修复结果、非代码发布备忘与压测对比。',
    report:
      '已承接开发机 Agy App 会话上下文并完成修复验证：支付回调流式输出的帧缓冲已改为按块即时 flush，P99 首字节延迟从 74ms 降至 42ms，非 Git 目录发布备忘已同步收口，千级会话压测与断线重连回归全部通过。',
  },
  parallel: {
    id: 'parallel',
    label: '场景 2 · 手机 4 线并行 + 跨家族 Review + 智能路由（v0.16）',
    title: '手机 4 线并发研发、跨家族复核与智能路由省额',
    eyebrow: 'v0.16 Mobile Parallel Dev · Smart Effort Guard + Cross-Family Review',
    goal: '手机 2 KB 骨架秒开一句话派 4 条并发线，智能路由阻断子会话隐式继承主控 xhigh，异构模型交叉复核后仅对 1 处背压分歧弹出待拍板卡。',
    action: '执行 4 线并行与智能路由护盘',
    task: '按智能路由把 3 条常规子任务降档至 medium/high 并执行跨家族只读复核，完成后合批回报。',
    report:
      '4 条并发线已合批收口：智能路由拦截 3 次子会话隐式继承 xhigh（实测避免 2.83× 耗时与 6.4× 推理量），异构模型交叉复核发现的背压边界已采纳修复，移动端同步 JS -54.5%，Prompt 缓存命中 95.1%–96.7%。',
  },
  assist: {
    id: 'assist',
    label: '场景 3 · AI 原生 PierAssistBar 一句话代配（v0.16）',
    title: 'AI 原生主控代配：零表单墙管理定时任务、插件与网关',
    eyebrow: 'v0.16 AI-Native Config · Coordinator-First <PierAssistBar />',
    goal: '在插件、定时任务与通道页直接用大白话交给主控代配规则与巡检任务，告别复杂表单墙，敏感凭据严格隔离在本地 0600 表单。',
    action: '一句话代配静默聚合与定时巡检',
    task: '帮我配置工作日早 9 点多设备健康摘要，并给答疑通道开启 30s 静默聚合监听且绝不自动刷屏。',
    report:
      '主控已完成配置落盘：已启用 30s 静默聚合与工作日定时巡检任务，原生会话保持 0 提示词注入，所有敏感密钥继续隔离在本机 0600 凭据存储中。',
  },
} as const;

export const demoScenariosEn: Record<DemoScenarioId, DemoScenarioSpec> = {
  context: {
    id: 'context',
    label: 'Scenario 1 · General Non-Git Workflows & @Context (v0.16)',
    title: 'General Multi-Track Workflows (Zero Git Noise Outside Repos)',
    eyebrow: 'v0.16 General Orchestration · Non-Git Auto-Hide + Cross-Device @Context',
    goal: 'Run engineering, research, and release docs together: Git auto-hides in non-Git folders while @session pulls live cross-device context with zero copy-paste.',
    action: 'Verify Cross-Device Fix',
    task: 'Using the streaming flush root cause found in the Linux devbox Agy session, summarize the fix, release notes, and P99 benchmark comparison.',
    report:
      'Verified fix using context from the Linux Devbox Agy App session: payment callback streaming now flushes per chunk immediately, reducing P99 TTFB latency from 74 ms to 42 ms (-43%), with non-Git release notes updated and 1,000+ session load tests passing.',
  },
  parallel: {
    id: 'parallel',
    label: 'Scenario 2 · Mobile 4-Track Dev + Cross-Family Review + Smart Routing (v0.16)',
    title: 'Mobile 4-Track Parallel Dev, Cross-Family Review & Quota-Aware Routing',
    eyebrow: 'v0.16 Mobile Parallel Dev · Smart Effort Guard + Cross-Family Review',
    goal: 'Open instantly on mobile (2 KB shell), dispatch 4 parallel tracks with smart routing blocking implicit xhigh inheritance, and sign off one cross-family review finding.',
    action: 'Run 4-Track Parallel Guarded Dispatch',
    task: 'Guard child dispatches against implicit xhigh inheritance, run cross-family read-only review, and batch receipts.',
    report:
      'All 4 tracks merged cleanly: smart routing blocked 3 implicit xhigh inherits (avoiding 2.83× duration & 6.4× reasoning cost), cross-family review backpressure fix approved, mobile sync JS -54.5%, cache hit 95.1%–96.7%.',
  },
  assist: {
    id: 'assist',
    label: 'Scenario 3 · AI-Native <PierAssistBar /> One-Line Setup (v0.16)',
    title: 'AI-Native Coordinator Assist: Zero Form Walls for Cron, Plugins & Gateways',
    eyebrow: 'v0.16 AI-Native Config · Coordinator-First <PierAssistBar />',
    goal: 'Describe automations, observation rules, and plugin setups in plain language via <PierAssistBar /> while credentials remain isolated in local 0600 storage.',
    action: 'Configure Silent Observe & Cron in 1 Line',
    task: 'Enable a weekday 09:00 cross-device digest and 30s silent aggregation without spamming group chats.',
    report:
      'Coordinator saved the rules cleanly: 30s silent aggregation and weekday digest are active with zero prompt injection on standalone sessions and local 0600 credential isolation.',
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
