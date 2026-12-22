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
    label: '场景 1 · 通用多线协同与非代码目录体验',
    title: '通用多线协同（方案调研 × 研发收尾）',
    eyebrow: 'General Multi-Track · Non-Git Auto-Hide + Cross-Device @Context',
    goal: '在同一工作台并行推进发布方案、竞品纪要与研发收尾：非代码目录自动隐藏 Git 界面，跨设备直接 @ 引用上下文，零手动复制粘贴。',
    action: '跨设备接力核对收尾',
    task: '结合 Linux 开发机定位的接口延迟原因，汇总发布页修复结果与发布会方案对齐结论。',
    report:
      '已承接开发机定位上下文并完成发布前收尾：发布页接口改为按块即时输出，弱网首屏等待减半，非代码目录的发布会方案与页面卖点已对齐，断线重连回归全部通过。',
  },
  parallel: {
    id: 'parallel',
    label: '场景 2 · 多线并行、异构模型复核与一键拍板',
    title: '多线并行推进、省额降档与交叉复核拍板',
    eyebrow: 'Parallel Execution · Smart Quota Guard + Cross-Family Review',
    goal: '一句需求并行拉起多条子线，自动按任务复杂度匹配思考深度以节省额度，异构模型交叉复核后仅把关键分歧升级为你的一键拍板卡。',
    action: '并行推进并汇总结论',
    task: '并行核对文案与接口收尾，常规子任务自动省额降档，再拉另一套模型交叉复核后汇报。',
    report:
      '4 条并行线已合批收口：常规子任务已自动采用均衡思考深度避免过度烧额，异构模型交叉复核确认零阻塞问题，上线节奏已整理为 A/B/C 选项等待你一键拍板。',
  },
  assist: {
    id: 'assist',
    label: '场景 3 · 一句话代配插件与定时任务',
    title: '一句话代配：告别插件与定时任务表单墙',
    eyebrow: 'Coordinator Assist · Plain-Language Automation & Plugin Setup',
    goal: '在插件与定时任务页直接用大白话交代需求，由主控自动完成配置落盘，敏感凭据始终留在本地加密存储中。',
    action: '一句话代配定时巡检',
    task: '帮我加一条工作日早 9 点跨设备健康摘要，仅在异常时提醒，不要频繁刷屏。',
    report:
      '已按你的要求完成配置落盘：工作日早 9 点巡检任务已启用，普通独立会话保持零侵入，所有凭据继续隔离在本地存储中。',
  },
} as const;

export const demoScenariosEn: Record<DemoScenarioId, DemoScenarioSpec> = {
  context: {
    id: 'context',
    label: 'Scenario 1 · General Multi-Track & Non-Git Folders',
    title: 'General Multi-Track Collaboration (Briefs × Engineering)',
    eyebrow: 'General Multi-Track · Non-Git Auto-Hide + Cross-Device @Context',
    goal: 'Run launch briefs, research, and engineering side by side: Git stays hidden outside code repos while cross-device @ mentions pull live context with zero copy-paste.',
    action: 'Verify Cross-Device Sign-Off',
    task: 'Using the API latency finding from the Linux devbox, summarize the launch page fix and brief alignment.',
    report:
      'Verified launch sign-off across devices: responses now stream per chunk for crisp first paint, copy matches the non-Git launch brief, and reconnect recovery checks all passed.',
  },
  parallel: {
    id: 'parallel',
    label: 'Scenario 2 · Parallel Review & One-Click Decisions',
    title: 'Parallel Execution, Smart Quota Savings & Cross-Model Review',
    eyebrow: 'Parallel Execution · Smart Quota Guard + Cross-Family Review',
    goal: 'Dispatch multiple tracks in parallel, match reasoning depth to task complexity to save quota, and review key choices via a one-click decision card.',
    action: 'Run Parallel Review',
    task: 'Keep routine tracks lightweight to save quota, run a second-model review, and batch the summary.',
    report:
      'All 4 parallel tracks completed cleanly: routine tracks stayed lightweight to protect weekly quota, second-model review found zero blockers, and rollout choices A/B/C are ready for your sign-off.',
  },
  assist: {
    id: 'assist',
    label: 'Scenario 3 · One-Line Plugin & Automation Setup',
    title: 'One-Line Coordinator Assist: Zero Form Walls',
    eyebrow: 'Coordinator Assist · Plain-Language Automation & Plugin Setup',
    goal: 'Describe schedules and plugin rules in plain language while sensitive credentials stay isolated locally.',
    action: 'Add Weekday Digest in 1 Line',
    task: 'Add a weekday 09:00 cross-device health digest that alerts only when something needs attention.',
    report:
      'Saved your weekday 09:00 digest cleanly with zero prompt injection on standalone sessions and local credential isolation.',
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
