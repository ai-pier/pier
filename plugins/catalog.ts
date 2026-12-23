export const bundledPluginDisplay = {
  matters: {
    name: 'Matters',
    icon: 'layers',
    zh: '多级事项分组、共享记忆与多主控调度。',
    en: 'Group sessions, share inherited memory and coordinate work.',
  },
  terminal: {
    name: 'Terminal',
    icon: 'terminal',
    zh: '在工作台打开本机或远端设备的交互式终端。',
    en: 'Open interactive terminals on local or remote devices.',
  },
  preview: {
    name: 'Preview',
    icon: 'eye',
    zh: '在工作台预览本地与跨设备网页及开发服务。',
    en: 'Preview local and remote web pages and dev servers.',
  },
  usage: {
    name: 'Usage',
    icon: 'barChart',
    zh: '多通道 Token 用量统计、趋势看板与账单分析。',
    en: 'Track multi-channel token usage and analytics dashboards.',
  },
  files: {
    name: 'Files',
    icon: 'folder',
    zh: '跨设备沙箱浏览、搜索与编辑工作区文件。',
    en: 'Browse, search and edit workspace files across devices.',
  },
  git: {
    name: 'Git',
    icon: 'gitBranch',
    zh: '跨设备查看 Git 变更 Diff、行级批注与本地提交。',
    en: 'Inspect Git diffs, comment on lines and commit locally.',
  },
  screen: {
    name: 'Screen',
    icon: 'device',
    zh: '跨设备观察或操控远端桌面（VNC）并截屏回传。',
    en: 'Observe or control remote desktops (VNC) and capture screens.',
  },
  cron: {
    name: 'Cron',
    icon: 'sparkles',
    zh: '按 5 段 Cron 表达式或定时触发自动派发与唤醒会话。',
    en: 'Schedule recurring cron jobs and one-shot session triggers.',
  },
  notify: {
    name: 'Notify',
    icon: 'bell',
    zh: '防打扰主动触达与移动闭环（PWA 推送与飞书长连接交互卡片）。',
    en: 'Proactive notifications and mobile decision loop via Web Push and Feishu cards.',
  },
  sync: {
    name: 'Sync',
    icon: 'refresh',
    zh: '跨设备双向同步记忆、技能、规则与 MCP 配置，零污染局部写入并支持一键回滚。',
    en: 'Bidirectional cross-device sync for memories, skills, rules and MCP configs with lossless rollback.',
  },
  briefing: {
    name: 'Overview',
    icon: 'bell',
    zh: '总览 · 统一收拢待拍板、多事项统筹与 0 Token 确定性队列，默认静默按需开启。',
    en: 'Overview · Unify pending decisions and multi-matter coordination with a 0-token deterministic queue, enabled on demand.',
  },
} as const;
