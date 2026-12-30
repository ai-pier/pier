export type CaptainLocale = 'zh' | 'en';

export interface CaptainCopy {
  title: string;
  mattersReady: string;
  mattersDegraded: string;
  settingsBtn: string;
  collapsePane: string;
  expandPane: string;
  pendingFloatLabel: (count: number) => string;
  mobileStripSummary: (pending: number, running: number) => string;
  mobileStripExpand: string;
  tabPending: string;
  tabRunning: string;
  tabDigest: string;
  onboardingBadge: string;
  onboardingTitle: string;
  onboardingDesc: string;
  onboardingCta: string;
  onboardingStarting: string;
  onboardingHint: string;
  onboardingInputPlaceholder: string;
  onboardingSend: string;
  onboardingAdvancedCwd: string;
  onboardingCwdPlaceholder: string;
  onboardingSamples: readonly string[];
  noRuntimeHint: string;
  badgeActionNeeded: string;
  badgeReview: string;
  badgeInfo: string;
  replyAction: string;
  previewAction: string;
  watchAction: string;
  snoozeAction: string;
  dismissAction: string;
  muteMatterAction: string;
  replyPlaceholder: string;
  replySend: string;
  replyCancel: string;
  quickReplies: readonly string[];
  routeExisting: string;
  routeCreated: string;
  worktreeTag: string;
  choiceTitleAmbiguous: string;
  choiceTitleDuplicate: string;
  choiceConfirming: string;
  emptyPending: string;
  emptyRunning: string;
  emptyDigest: string;
  digestHeading: string;
  digestMorning: string;
  digestEvening: string;
  digestCompleted: string;
  digestCarryOver: string;
  digestRefreshBtn: string;
  digestRecentHistory: string;
  digestStateReplied: string;
  digestStateSnoozed: string;
  digestStateDismissed: string;
  settingsTitle: string;
  settingsClose: string;
  settingsExclusionsTitle: string;
  settingsExclusionsDesc: string;
  exclusionNormal: string;
  exclusionMuted: string;
  exclusionIsolated: string;
  exclusionAddPlaceholder: string;
  exclusionAddMute: string;
  exclusionAddIsolate: string;
  exclusionEmpty: string;
  settingsDigestTitle: string;
  settingsDigestMorning: string;
  settingsDigestEvening: string;
  settingsPolicyTitle: string;
  settingsPolicyDesc: string;
  settingsPolicyKeyPlaceholder: string;
  settingsPolicyValPlaceholder: string;
  settingsPolicyAdd: string;
  settingsPolicyEmpty: string;
  settingsCaptainsTitle: string;
  settingsCaptainsDesc: string;
  settingsNewCaptainPlaceholder: string;
  settingsCreateCaptain: string;
  settingsDeleteCaptain: string;
  settingsDefaultTag: string;
  mattersNotInstalled: string;
  mattersDisabled: string;
  mattersRestartRequired: string;
  mattersIncompatible: string;
  mattersUnavailable: string;
  mattersInstallBtn: string;
  mattersEnableBtn: string;
  mattersAdminOnlyHint: string;
  toastReplySent: string;
  toastChoiceResolved: string;
  toastSnoozed: string;
  toastDismissed: string;
  toastMuted: string;
  toastIsolated: string;
  toastRestored: string;
  toastCaptainStarted: string;
  toastCaptainDeleted: string;
  toastPolicySaved: string;
  toastDigestRefreshed: string;
  previewUnavailable: string;
  switchCaptainLabel: string;
}

const ZH: CaptainCopy = {
  title: '船长',
  mattersReady: '事项底座已就绪',
  mattersDegraded: '事项底座未就绪',
  settingsBtn: '设置',
  collapsePane: '收起右栏',
  expandPane: '展开态势栏',
  pendingFloatLabel: (n) => `${n} 项待处理`,
  mobileStripSummary: (p, r) => `${p} 项待处理 · ${r} 个进行中`,
  mobileStripExpand: '展开 ▾',
  tabPending: '待处理',
  tabRunning: '进行中',
  tabDigest: '今日航志',
  onboardingBadge: '单入口总控 · 后台事项真隔离',
  onboardingTitle: '你好，我是你的 AI Pier 船长',
  onboardingDesc:
    '不必先学事项树或手动建工作区。直接把需求交给我，我会在后台自动拆分事项、隔离工作副本、把需要拍板的卡点收口到你眼前。',
  onboardingCta: '一键启用船长',
  onboardingStarting: '正在启动…',
  onboardingHint: '自动关联 Matters 事项隔离底座',
  onboardingInputPlaceholder: '或者直接输入第一句话，立即启用并派活…',
  onboardingSend: '发送 ↵',
  onboardingAdvancedCwd: '工作目录（可选）',
  onboardingCwdPlaceholder: '留空自动使用隔离目录',
  onboardingSamples: [
    '看看现在有哪些事项卡着等我？',
    '新开一个事项：补充支付回调超时单测',
    '汇总今天各事项的推进状态',
  ],
  noRuntimeHint: '未检测到可用运行时，将使用默认运行时初始化。',
  badgeActionNeeded: '待拍板',
  badgeReview: '待验收',
  badgeInfo: '动态',
  replyAction: '回复拍板',
  previewAction: '浮层看',
  watchAction: '看',
  snoozeAction: '暂缓',
  dismissAction: '忽略',
  muteMatterAction: '静音此事项',
  replyPlaceholder: '直接回复原事项主控（不经过船长上下文）…',
  replySend: '发送',
  replyCancel: '取消',
  quickReplies: ['同意按方案执行', '先暂缓，稍后补充'],
  routeExisting: '↗ 转交',
  routeCreated: '+ 新建',
  worktreeTag: 'Worktree',
  choiceTitleAmbiguous: '存在多个候选事项，为防串台请点选归属：',
  choiceTitleDuplicate: '检测到同类任务正在进行中，请确认处理方式：',
  choiceConfirming: '正在确认…',
  emptyPending: '当前没有需要你拍板的事项，一切运转平稳。',
  emptyRunning: '暂无进行中的路由或活跃事项。',
  emptyDigest: '今日暂无已归档航志，点击右上角可刷新最新态势。',
  digestHeading: '今日航志',
  digestMorning: '早间开盘简报',
  digestEvening: '晚间每日总结',
  digestCompleted: '已推进',
  digestCarryOver: '待接力',
  digestRefreshBtn: '生成快照',
  digestRecentHistory: '近期处理记录',
  digestStateReplied: '已拍板',
  digestStateSnoozed: '已暂缓',
  digestStateDismissed: '已忽略',
  settingsTitle: '船长设置与排除规则',
  settingsClose: '关闭',
  settingsExclusionsTitle: '按事项排除（两档控制）',
  settingsExclusionsDesc:
    '「仅不自动派发/静音」屏蔽该事项上行提醒但仍可手动派发；「彻底静默隔离」对船长完全不可见且禁止路由。',
  exclusionNormal: '正常纳管',
  exclusionMuted: '仅不自动派发',
  exclusionIsolated: '彻底静默隔离',
  exclusionAddPlaceholder: '输入事项 ID…',
  exclusionAddMute: '加入静音',
  exclusionAddIsolate: '彻底隔离',
  exclusionEmpty: '暂无活跃事项记录，可输入事项 ID 手动配置排除。',
  settingsDigestTitle: '每日航志开关',
  settingsDigestMorning: '早间开盘简报（隔夜产出与待拍板清单）',
  settingsDigestEvening: '晚间每日总结（当日完成事项与次日接力）',
  settingsPolicyTitle: '偏好记忆',
  settingsPolicyDesc: '保存协作习惯（不包含业务代码或事项正文），换代时自动继承。',
  settingsPolicyKeyPlaceholder: '偏好键名（如 reply_style）',
  settingsPolicyValPlaceholder: '偏好内容（如 默认优先走 Worktree 隔离）',
  settingsPolicyAdd: '添加',
  settingsPolicyEmpty: '尚未配置偏好记忆。',
  settingsCaptainsTitle: '管理船长',
  settingsCaptainsDesc: '仅存在 1 位船长时顶栏保持极简；新增第 2 位后顶栏自动浮现切换器。',
  settingsNewCaptainPlaceholder: '新船长名称（如 工作船长）',
  settingsCreateCaptain: '新增船长',
  settingsDeleteCaptain: '移除',
  settingsDefaultTag: '默认',
  mattersNotInstalled: '尚未安装 Matters 事项底座，船长路由与隔离功能暂不可用。',
  mattersDisabled: 'Matters 事项底座已安装但未启用，请先启用以解锁完整路由隔离。',
  mattersRestartRequired: 'Matters 事项底座已变更，需要重启 Hub 后生效。',
  mattersIncompatible: '当前 Matters 版本不兼容，请升级后使用。',
  mattersUnavailable: 'Matters 事项底座暂不可用，路由已暂停保护。',
  mattersInstallBtn: '一键安装 Matters',
  mattersEnableBtn: '一键启用 Matters',
  mattersAdminOnlyHint: '请联系工作区管理员在插件管理中启用 Matters。',
  toastReplySent: '已直投原事项主控（0 经过船长上下文）',
  toastChoiceResolved: '已完成归属确认并派发',
  toastSnoozed: '已暂缓该条提醒',
  toastDismissed: '已忽略该条提醒',
  toastMuted: '已将该事项设为「仅不自动派发/静音」',
  toastIsolated: '已将该事项设为「彻底静默隔离」',
  toastRestored: '已恢复该事项正常纳管',
  toastCaptainStarted: '船长已就绪',
  toastCaptainDeleted: '已移除该船长实例',
  toastPolicySaved: '偏好记忆已保存',
  toastDigestRefreshed: '已更新今日航志快照',
  previewUnavailable: '当前宿主版本不支持原地预览。',
  switchCaptainLabel: '切换船长',
};

const EN: CaptainCopy = {
  title: 'Captain',
  mattersReady: 'Matters Ready',
  mattersDegraded: 'Matters Unavailable',
  settingsBtn: 'Settings',
  collapsePane: 'Hide panel',
  expandPane: 'Show panel',
  pendingFloatLabel: (n) => `${n} pending`,
  mobileStripSummary: (p, r) => `${p} pending · ${r} running`,
  mobileStripExpand: 'Expand ▾',
  tabPending: 'Pending',
  tabRunning: 'In Progress',
  tabDigest: 'Daily Log',
  onboardingBadge: 'Single-Entry Control · Isolated Matters',
  onboardingTitle: 'Hi, I am your AI Pier Captain',
  onboardingDesc:
    'No need to manage matter trees or worktrees manually. Tell me what you need—I split tasks into isolated matters and surface decisions right here.',
  onboardingCta: 'Start Captain',
  onboardingStarting: 'Starting…',
  onboardingHint: 'Automatically linked with Matters isolation',
  onboardingInputPlaceholder: 'Or type your first instruction to start immediately…',
  onboardingSend: 'Send ↵',
  onboardingAdvancedCwd: 'Working directory (optional)',
  onboardingCwdPlaceholder: 'Leave empty for an isolated workspace',
  onboardingSamples: [
    'What matters are waiting for my decision?',
    'Start a new matter: add payment timeout unit tests',
    'Summarize progress across active matters today',
  ],
  noRuntimeHint: 'No runtime detected; will initialize with the default runtime.',
  badgeActionNeeded: 'Action Needed',
  badgeReview: 'Review',
  badgeInfo: 'Update',
  replyAction: 'Reply',
  previewAction: 'Preview',
  watchAction: 'View',
  snoozeAction: 'Snooze',
  dismissAction: 'Dismiss',
  muteMatterAction: 'Mute matter',
  replyPlaceholder: 'Reply directly to the matter lead (bypasses Captain context)…',
  replySend: 'Send',
  replyCancel: 'Cancel',
  quickReplies: ['Approve and proceed', 'Hold for now'],
  routeExisting: '↗ Routed',
  routeCreated: '+ Created',
  worktreeTag: 'Worktree',
  choiceTitleAmbiguous: 'Multiple candidate matters matched. Select the destination:',
  choiceTitleDuplicate: 'A similar task is already in progress. Choose how to proceed:',
  choiceConfirming: 'Confirming…',
  emptyPending: 'All clear—no decisions waiting on you.',
  emptyRunning: 'No active routes or in-progress matters yet.',
  emptyDigest: 'No daily log generated yet. Click refresh to capture current status.',
  digestHeading: 'Daily Log',
  digestMorning: 'Morning Briefing',
  digestEvening: 'Evening Summary',
  digestCompleted: 'Completed',
  digestCarryOver: 'Carry-over',
  digestRefreshBtn: 'Refresh Log',
  digestRecentHistory: 'Recent Decisions',
  digestStateReplied: 'Replied',
  digestStateSnoozed: 'Snoozed',
  digestStateDismissed: 'Dismissed',
  settingsTitle: 'Captain Settings & Exclusions',
  settingsClose: 'Close',
  settingsExclusionsTitle: 'Per-Matter Exclusions (Two Tiers)',
  settingsExclusionsDesc:
    '"Mute upstream" stops automatic notifications while keeping manual dispatch; "Isolate completely" hides the matter from Captain entirely.',
  exclusionNormal: 'Managed',
  exclusionMuted: 'Mute upstream',
  exclusionIsolated: 'Isolate completely',
  exclusionAddPlaceholder: 'Enter matter ID…',
  exclusionAddMute: 'Mute',
  exclusionAddIsolate: 'Isolate',
  exclusionEmpty: 'No active matters discovered yet. Enter a matter ID to configure exclusions.',
  settingsDigestTitle: 'Daily Log Schedule',
  settingsDigestMorning: 'Morning Briefing (overnight output & pending decisions)',
  settingsDigestEvening: 'Evening Summary (completed work & next-day handoff)',
  settingsPolicyTitle: 'Policy Memory',
  settingsPolicyDesc: 'Collaboration preferences inherited across Captain generations.',
  settingsPolicyKeyPlaceholder: 'Key (e.g. reply_style)',
  settingsPolicyValPlaceholder: 'Value (e.g. Prefer worktree isolation)',
  settingsPolicyAdd: 'Add',
  settingsPolicyEmpty: 'No policy memories saved yet.',
  settingsCaptainsTitle: 'Manage Captains',
  settingsCaptainsDesc:
    'The header stays minimal with 1 captain; adding a 2nd reveals the captain switcher.',
  settingsNewCaptainPlaceholder: 'Captain name (e.g. Work Captain)',
  settingsCreateCaptain: 'Add Captain',
  settingsDeleteCaptain: 'Remove',
  settingsDefaultTag: 'Default',
  mattersNotInstalled: 'Matters plugin is not installed. Routing and isolation are unavailable.',
  mattersDisabled: 'Matters plugin is disabled. Enable it to unlock routing and isolation.',
  mattersRestartRequired: 'Matters state changed. Restart Hub to apply.',
  mattersIncompatible: 'Installed Matters version is incompatible.',
  mattersUnavailable: 'Matters plugin is currently unavailable.',
  mattersInstallBtn: 'Install Matters',
  mattersEnableBtn: 'Enable Matters',
  mattersAdminOnlyHint: 'Ask a workspace administrator to enable Matters in Plugins.',
  toastReplySent: 'Delivered directly to matter lead (0 Captain turns)',
  toastChoiceResolved: 'Selection confirmed and dispatched',
  toastSnoozed: 'Item snoozed',
  toastDismissed: 'Item dismissed',
  toastMuted: 'Matter set to mute upstream',
  toastIsolated: 'Matter isolated completely',
  toastRestored: 'Matter restored to managed scope',
  toastCaptainStarted: 'Captain is ready',
  toastCaptainDeleted: 'Captain removed',
  toastPolicySaved: 'Preference saved',
  toastDigestRefreshed: 'Daily log snapshot updated',
  previewUnavailable: 'In-place preview is not supported by this host version.',
  switchCaptainLabel: 'Switch captain',
};

export function getCaptainCopy(locale: CaptainLocale): CaptainCopy {
  return locale === 'en' ? EN : ZH;
}

export function formatRelativeWait(iso: string, locale: CaptainLocale): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (locale === 'en') {
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const h = Math.floor(diffMin / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `已等 ${diffMin} 分钟`;
  const h = Math.floor(diffMin / 60);
  if (h < 24) return `已等 ${h} 小时`;
  return `已等 ${Math.floor(h / 24)} 天`;
}
