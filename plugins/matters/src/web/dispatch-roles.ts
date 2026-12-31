import type { DispatchMode } from '../model.ts';
const modeLabels = {
  work: {
    zh: '开发',
    en: 'Implementation',
    descZh: '修改代码并验证结果',
    descEn: 'Implement and verify changes',
  },
  debug: {
    zh: '故障排查',
    en: 'Diagnosis',
    descZh: '只读分析日志与代码，定位根因并提出修复建议',
    descEn: 'Trace failures and recommend fixes without making changes',
  },
  plan: {
    zh: '独立方案',
    en: 'Planning',
    descZh: '只读分析原始需求，独立提出方案',
    descEn: 'Propose an independent plan from the original request, read-only',
  },
  architecture: {
    zh: '架构设计',
    en: 'Architecture',
    descZh: '只读评估依赖、方案取舍和迁移风险',
    descEn: 'Assess dependencies, trade-offs and migration risks, read-only',
  },
  review: {
    zh: '审查核实',
    en: 'Review',
    descZh: '只读审查改动、方案或分析报告',
    descEn: 'Review changes, proposals or reports, read-only',
  },
  triage: {
    zh: '问题分诊',
    en: 'Triage',
    descZh: '只读收集事实，判断范围和优先级',
    descEn: 'Collect facts and prioritize issues, read-only',
  },
  visual: {
    zh: '视觉分析',
    en: 'Visual analysis',
    descZh: '只读检查截图和界面，需要支持图片的模型',
    descEn: 'Inspect screenshots with an image-capable model, read-only',
  },
  fast: {
    zh: '快速处理',
    en: 'Quick tasks',
    descZh: '范围明确的简单操作，按授权执行',
    descEn: 'Run small, well-defined tasks within granted permissions',
  },
  general: {
    zh: '通用任务',
    en: 'General tasks',
    descZh: '按授权处理其他任务',
    descEn: 'Handle other tasks within granted permissions',
  },
} satisfies Record<DispatchMode, { zh: string; en: string; descZh: string; descEn: string }>;

const DISPATCH_MODES = (Object.keys(modeLabels) as DispatchMode[]).map((key) => ({
  key,
  ...modeLabels[key],
}));
export const roles = [
  {
    key: 'coordinator' as const,
    zh: '主控',
    en: 'Coordinator',
    descZh: '沟通习惯、决策原则与验收要求。领航主控从首轮起遵循，协作细则按需读取。',
    descEn:
      'Communication, decisions and acceptance. Pilot leads get these from the first turn and read the workflow on demand.',
  },
  ...DISPATCH_MODES,
];
