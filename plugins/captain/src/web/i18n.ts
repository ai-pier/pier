import { getCaptainDigestLedgerCopy, type CaptainDigestLedgerCopy } from './i18n-digest.ts';

export type CaptainLocale = 'zh' | 'en';

export interface CaptainCopy extends CaptainDigestLedgerCopy {
  title: string;
  managedMattersLabel: (count: number) => string;
  policyBtn: string;
  switchCaptainLabel: string;
  composerPlaceholder: string;
  routeComposerPlaceholder: (label: string) => string;
  hostSessionUnsupported: string;

  // Onboarding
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

  // Capsules & Panels
  capsuleDecisions: string;
  capsuleRunning: string;
  capsuleDigest: string;
  capsuleNoDecisionsToast: string;
  panelCollapse: string;
  panelPrev: string;
  panelNext: string;
  viewOriginalSession: string;
  locateMessage: string;
  drawerPreviewAction: string;

  // Decision Card
  severityUrgent: string;
  severityDecision: string;
  severityAttention: string;
  recommendedTag: string;
  evidenceTitle: (count: number) => string;
  replyViaComposerBtn: string;
  replyViaComposerCaptainBtn: string;
  delegateToCaptainBtn: string;
  learnProgressBtn: string;
  dismissSelfCardBtn: string;
  triageNoteL0: string;
  triageNoteL1: string;
  triageNoteCaptain: string;
  submittingAction: string;

  // RouteChip
  routeChipPrefix: string;
  routeChipClose: string;

  // Running & Digest Trays
  runningHeading: (count: number) => string;
  runningEmpty: string;
  runningEmptyWithManaged: (managedCount: number) => string;
  runningLeadActive: string;
  runningLeadWaiting: (count: number) => string;
  runningChildrenActive: (count: number) => string;
  runningExtraChildren: (count: number) => string;
  stateRunning: string;
  stateWaiting: string;
  stateIdle: string;
  digestHeading: (count: number) => string;
  digestEmpty: string;
  digestTruncatedHint: (shown: number, total: number) => string;
  digestLoadMore: string;
  digestKindProgress: string;
  digestKindCompleted: string;
  digestKindFiltered: string;
  digestKindDaily: string;

  // Choice Pills
  choiceTitleAmbiguous: string;
  choiceTitleDuplicate: string;
  choiceConfirming: string;

  // Policy Drawer
  drawerTitle: string;
  drawerClose: string;
  drawerL0Title: string;
  drawerL0Desc: string;
  drawerL1Title: (count: number) => string;
  drawerL1Empty: string;
  drawerPolicyDelete: string;
  drawerPolicyActionDigest: string;
  drawerPolicyActionIgnore: string;
  drawerPolicyActionDecision: string;
  drawerPolicyKindMatter: string;
  drawerPolicyKindCategory: string;
  drawerPolicyKindKeyword: string;
  drawerPolicyKindSource: string;
  drawerExclusionsTitle: string;
  drawerExclusionsDesc: string;
  exclusionNormal: string;
  exclusionMuted: string;
  exclusionIsolated: string;
  exclusionAddPlaceholder: string;
  exclusionAddMute: string;
  exclusionAddIsolate: string;
  exclusionEmpty: string;
  drawerStandaloneTitle: string;
  drawerStandaloneDesc: string;
  standaloneToggleOn: string;
  standaloneToggleOff: string;
  standaloneGroupsOnlyHint: string;
  standaloneMutePlaceholder: string;
  standaloneMuteBtn: string;
  standaloneUnmuteBtn: string;
  standaloneMutedEmpty: string;
  drawerCaptainsTitle: string;
  drawerCaptainsDesc: string;
  drawerNewCaptainPlaceholder: string;
  drawerCreateCaptain: string;
  drawerDeleteCaptain: string;
  drawerDefaultTag: string;
  drawerHandoverTitle: string;
  drawerHandoverDesc: string;
  drawerHandoverGenMeta: (generation: number, agent: string, model?: string) => string;
  drawerHandoverSummaryPlaceholder: string;
  drawerHandoverBtn: string;
  drawerHandoverConfirmTitle: string;
  drawerHandoverConfirmDesc: string;
  drawerHandoverConfirmBtn: string;
  drawerHandoverCancelBtn: string;
  drawerHandoverRunning: string;
  drawerHandoverForceLabel: string;
  toastCaptainHandedOver: (generation: number) => string;

  // Matters Degraded Banner
  mattersNotInstalled: string;
  mattersDisabled: string;
  mattersRestartRequired: string;
  mattersIncompatible: string;
  mattersUnavailable: string;
  mattersInstallBtn: string;
  mattersEnableBtn: string;
  mattersAdminOnlyHint: string;

  // Toasts & Receipts
  toastCaptainStarted: string;
  toastCaptainDeleted: string;
  toastDecisionSent: string;
  toastCaptainReplied: string;
  toastDismissed: string;
  toastDelegated: string;
  toastLearnProgress: string;
  toastRouteSent: string;
  toastChoiceResolved: string;
  toastPolicyDeleted: string;
  toastMuted: string;
  toastIsolated: string;
  toastRestored: string;
  previewUnavailable: string;
  locateUnavailable: string;
  receiptLearnProgress: (label: string) => string;
  receiptDismissed: (label: string) => string;
}

const ZH: CaptainCopy = {
  ...getCaptainDigestLedgerCopy('zh'),
  title: '船长',
  managedMattersLabel: (n) => `纳管 ${n} 个事项`,
  policyBtn: '策略',
  switchCaptainLabel: '切换船长',
  composerPlaceholder: '给船长发消息，支持粘贴图片、@ 引用会话、直接插入当前轮次…',
  routeComposerPlaceholder: (label) => `直接回复「${label}」，支持图片与附件，发送后自动切回船长…`,
  hostSessionUnsupported: '当前宿主版本不支持原生会话挂载，请升级 AI Pier 后使用。',

  onboardingBadge: '单入口总控 · 后台事项真隔离',
  onboardingTitle: '你好，我是你的 AI Pier 船长',
  onboardingDesc:
    '直接把需求交给我，我在后台自动拆分事项并过滤过程汇报；只有真正需要你拍板的决策才会收敛到输入框上方。',
  onboardingCta: '启用船长',
  onboardingStarting: '正在启动…',
  onboardingHint: '复用原生会话体验与 Matters 事项隔离',
  onboardingInputPlaceholder: '或者直接输入第一句话，立即启用并派活…',
  onboardingSend: '发送 ↵',
  onboardingAdvancedCwd: '工作目录（可选）',
  onboardingCwdPlaceholder: '留空自动使用默认工作目录',
  onboardingSamples: [
    '看看现在有哪些事项需要我拍板？',
    '新开一个事项：补充支付回调超时单测',
    '汇总今天各事项的推进状态',
  ],
  noRuntimeHint: '未检测到可用运行时，将使用默认运行时初始化。',

  capsuleDecisions: '待我处理',
  capsuleRunning: '运行中',
  capsuleDigest: '今日航志',
  capsuleNoDecisionsToast: '当前没有需要你拍板的事项（普通汇报已自动收纳至今日航志）',
  panelCollapse: '收起',
  panelPrev: '上一条',
  panelNext: '下一条',
  viewOriginalSession: '看原会话',
  locateMessage: '定位到消息',
  drawerPreviewAction: '查看',

  severityUrgent: '待确认',
  severityDecision: '需拍板',
  severityAttention: '留意',
  recommendedTag: '推荐',
  evidenceTitle: (n) => (n > 0 ? `查看原会话背景摘录（${n} 条）` : '查看原会话背景摘录'),
  replyViaComposerBtn: '在下方输入框回复该事项',
  replyViaComposerCaptainBtn: '在下方输入框回复',
  delegateToCaptainBtn: '交给船长甄别',
  learnProgressBtn: '这类归入进展，不再找我拍板',
  dismissSelfCardBtn: '已阅关闭',
  triageNoteL0: '关键阻塞直通',
  triageNoteL1: '经船长分诊提级',
  triageNoteCaptain: '船长主动提醒',
  submittingAction: '处理中…',

  routeChipPrefix: '正在直接回复',
  routeChipClose: '切回与船长对话',

  runningHeading: (n) => `后台运行中 · ${n} 个事项`,
  runningEmpty: '当前没有后台运行中的事项。',
  runningEmptyWithManaged: (managedCount) =>
    managedCount > 0
      ? `当前没有后台运行中的事项 · 共纳管 ${managedCount} 个事项`
      : '当前没有后台运行中的事项。',
  runningLeadActive: '主控执行中',
  runningLeadWaiting: (n) => `等待 ${n} 个子任务`,
  runningChildrenActive: (n) => `${n} 个子任务运行中`,
  runningExtraChildren: (n) => `+${n} 子任务`,
  stateRunning: '运行中',
  stateWaiting: '等待中',
  stateIdle: '空闲',
  digestHeading: (n) => `今日航志 · 已自动收纳 ${n} 条进展`,
  digestEmpty: '今日暂无已归档进展，常规汇报会在分诊后自动收敛于此。',
  digestTruncatedHint: (shown, total) => `已展示最新 ${shown} 条，今日共 ${total} 条进展`,
  digestLoadMore: '加载更多',
  digestKindProgress: '进展',
  digestKindCompleted: '已完成',
  digestKindFiltered: '已归入进展',
  digestKindDaily: '每日汇总',

  choiceTitleAmbiguous: '存在多个候选事项，为防串台请点选归属：',
  choiceTitleDuplicate: '检测到同类任务正在进行中，请确认处理方式：',
  choiceConfirming: '正在确认…',

  drawerTitle: '船长分诊策略与排除范围',
  drawerClose: '关闭',
  drawerL0Title: 'L0 硬门槛（零干扰直通）',
  drawerL0Desc: '仅原生待审批、待输入、显式上报或轮次失败直通「待我处理」，常规完成回报不打扰。',
  drawerL1Title: (n) => `L1 已学分诊策略（${n} 条）`,
  drawerL1Empty: '尚未沉淀自定义分诊策略。在决策卡点击「这类归入进展，不再找我拍板」即可一键学习。',
  drawerPolicyDelete: '删除',
  drawerPolicyActionDigest: '归入航志',
  drawerPolicyActionIgnore: '静默忽略',
  drawerPolicyActionDecision: '强制提级',
  drawerPolicyKindMatter: '按事项',
  drawerPolicyKindCategory: '按类别',
  drawerPolicyKindKeyword: '按关键词',
  drawerPolicyKindSource: '按来源',
  drawerExclusionsTitle: '事项排除范围',
  drawerExclusionsDesc:
    '「仅不自动派发」屏蔽该事项上行提醒但可手动派发；「彻底静默隔离」对船长完全不可见。',
  exclusionNormal: '正常纳管',
  exclusionMuted: '仅不自动派发',
  exclusionIsolated: '彻底静默隔离',
  exclusionAddPlaceholder: '输入事项 ID…',
  exclusionAddMute: '静音',
  exclusionAddIsolate: '隔离',
  exclusionEmpty: '暂无纳管事项记录，可输入事项 ID 手动配置。',
  drawerStandaloneTitle: '独立会话代理',
  drawerStandaloneDesc:
    '默认开启：未归入任何事项的一级会话在后台跑完或异常时自动提醒船长（现场实时已读对话自动防噪）。',
  standaloneToggleOn: '代理独立会话：已开启',
  standaloneToggleOff: '代理独立会话：已关闭',
  standaloneGroupsOnlyHint: '当前船长仅限定在指定事项组内工作，不代理事项外独立会话。',
  standaloneMutePlaceholder: '输入独立会话 ID 静音…',
  standaloneMuteBtn: '静音会话',
  standaloneUnmuteBtn: '恢复代理',
  standaloneMutedEmpty: '暂无被静音的独立会话。',
  drawerCaptainsTitle: '船长实例',
  drawerCaptainsDesc: '仅 1 位船长时顶栏保持极简；新增第 2 位后顶栏自动浮现切换器。',
  drawerNewCaptainPlaceholder: '新船长名称…',
  drawerCreateCaptain: '新增',
  drawerDeleteCaptain: '移除',
  drawerDefaultTag: '默认',
  drawerHandoverTitle: '一键换代瘦身',
  drawerHandoverDesc:
    '为当前船长无缝创建新一代精简会话，自动继承待拍板收件箱、近期路由与策略记忆，旧会话自动 1 跳重定向且不丢上下文。',
  drawerHandoverGenMeta: (gen, agent, model) =>
    model ? `当前 Gen ${gen} · ${agent} (${model})` : `当前 Gen ${gen} · ${agent}`,
  drawerHandoverSummaryPlaceholder: '可选：补充一句交接备忘…',
  drawerHandoverBtn: '一键换代瘦身',
  drawerHandoverConfirmTitle: '确认将当前船长换代至下一代？',
  drawerHandoverConfirmDesc:
    '新代次会自动携带精简交接摘要并切到前台，所有待拍板卡片与策略记忆 100% 保留。',
  drawerHandoverConfirmBtn: '确认换代',
  drawerHandoverCancelBtn: '取消',
  drawerHandoverRunning: '正在换代…',
  drawerHandoverForceLabel: '强制换代（跳过安静窗口检查）',
  toastCaptainHandedOver: (gen) => `船长已无损换代至 Gen ${gen}`,

  mattersNotInstalled: '尚未安装 Matters 事项底座，船长路由与隔离功能暂不可用。',
  mattersDisabled: 'Matters 事项底座已安装但未启用，请先启用以解锁完整路由隔离。',
  mattersRestartRequired: 'Matters 事项底座已变更，需要重启服务后生效。',
  mattersIncompatible: '当前 Matters 版本不兼容，请升级后使用。',
  mattersUnavailable: 'Matters 事项底座暂不可用，路由已暂停保护。',
  mattersInstallBtn: '一键安装 Matters',
  mattersEnableBtn: '一键启用 Matters',
  mattersAdminOnlyHint: '请联系工作区管理员在插件管理中启用 Matters。',

  toastCaptainStarted: '船长已就绪',
  toastCaptainDeleted: '已移除该船长实例',
  toastDecisionSent: '已将拍板结果回传对应事项主控',
  toastCaptainReplied: '已回复船长继续处理',
  toastDismissed: '已阅关闭',
  toastDelegated: '已交给船长核查甄别',
  toastLearnProgress: '已写入分诊策略并移入今日航志',
  toastRouteSent: '已直达回复对应事项主控并自动切回船长',
  toastChoiceResolved: '已完成归属确认并派发',
  toastPolicyDeleted: '已删除该条分诊策略',
  toastMuted: '已设为「仅不自动派发」',
  toastIsolated: '已设为「彻底静默隔离」',
  toastRestored: '已恢复正常纳管',
  previewUnavailable: '当前宿主版本不支持原地抽屉预览。',
  locateUnavailable: '未在当前对话中找到对应消息。',
  receiptLearnProgress: (label) => `已记住策略 · 「${label}」同类进展以后归入今日航志`,
  receiptDismissed: (label) => `已阅关闭「${label}」`,
};

const EN: CaptainCopy = {
  ...getCaptainDigestLedgerCopy('en'),
  title: 'Captain',
  managedMattersLabel: (n) => `${n} matters`,
  policyBtn: 'Policies',
  switchCaptainLabel: 'Switch captain',
  composerPlaceholder: 'Message Captain — paste images, @mention sessions, or steer live…',
  routeComposerPlaceholder: (label) =>
    `Reply directly to "${label}" — attachments supported, auto-returns to Captain…`,
  hostSessionUnsupported:
    'Native host session mounting is unavailable in this host version. Please upgrade AI Pier.',

  onboardingBadge: 'Single-Entry Control · Isolated Matters',
  onboardingTitle: 'Hi, I am your AI Pier Captain',
  onboardingDesc:
    'Tell me what you want done. I route work into isolated matters, file routine updates into your daily log, and surface only real decisions above the composer.',
  onboardingCta: 'Enable Captain',
  onboardingStarting: 'Starting…',
  onboardingHint: 'Native session thread + Matters isolation',
  onboardingInputPlaceholder: 'Or type your first instruction to start immediately…',
  onboardingSend: 'Send ↵',
  onboardingAdvancedCwd: 'Working directory (optional)',
  onboardingCwdPlaceholder: 'Leave empty for the default workspace directory',
  onboardingSamples: [
    'What decisions are waiting for me right now?',
    'Start a new matter: add payment timeout unit tests',
    'Summarize progress across active matters today',
  ],
  noRuntimeHint: 'No runtime detected; will initialize with the default runtime.',

  capsuleDecisions: 'Needs Me',
  capsuleRunning: 'Running',
  capsuleDigest: 'Daily Log',
  capsuleNoDecisionsToast: 'No pending decisions right now (routine updates are in Daily Log)',
  panelCollapse: 'Collapse',
  panelPrev: 'Previous',
  panelNext: 'Next',
  viewOriginalSession: 'View session',
  locateMessage: 'Locate message',
  drawerPreviewAction: 'View',

  severityUrgent: 'Confirm',
  severityDecision: 'Decision',
  severityAttention: 'Notice',
  recommendedTag: 'Recommended',
  evidenceTitle: (n) => (n > 0 ? `View source excerpts (${n})` : 'View source excerpts'),
  replyViaComposerBtn: 'Reply in composer below',
  replyViaComposerCaptainBtn: 'Reply in composer below',
  delegateToCaptainBtn: 'Ask Captain to triage',
  learnProgressBtn: 'Treat as progress, stop asking me',
  dismissSelfCardBtn: 'Mark read & close',
  triageNoteL0: 'Blocking gate',
  triageNoteL1: 'Escalated by Captain triage',
  triageNoteCaptain: 'Raised by Captain',
  submittingAction: 'Submitting…',

  routeChipPrefix: 'Replying directly to',
  routeChipClose: 'Switch back to Captain',

  runningHeading: (n) => `Running in background · ${n} ${n === 1 ? 'matter' : 'matters'}`,
  runningEmpty: 'No matters running in background right now.',
  runningEmptyWithManaged: (managedCount) =>
    managedCount > 0
      ? `No matters running in background · ${managedCount} managed`
      : 'No matters running in background right now.',
  runningLeadActive: 'Lead running',
  runningLeadWaiting: (n) => `Waiting ${n} ${n === 1 ? 'subtask' : 'subtasks'}`,
  runningChildrenActive: (n) => `${n} ${n === 1 ? 'subtask' : 'subtasks'} running`,
  runningExtraChildren: (n) => `+${n} ${n === 1 ? 'subtask' : 'subtasks'}`,
  stateRunning: 'Running',
  stateWaiting: 'Waiting',
  stateIdle: 'Idle',
  digestHeading: (n) => `Daily Log · ${n} updates archived`,
  digestEmpty: 'No archived updates today. Routine reports are triaged here automatically.',
  digestTruncatedHint: (shown, total) => `Showing latest ${shown} of ${total} updates today`,
  digestLoadMore: 'Load more',
  digestKindProgress: 'Progress',
  digestKindCompleted: 'Completed',
  digestKindFiltered: 'Archived',
  digestKindDaily: 'Daily',

  choiceTitleAmbiguous: 'Multiple candidate matters matched. Choose destination:',
  choiceTitleDuplicate: 'A similar task is already in progress. Choose how to proceed:',
  choiceConfirming: 'Confirming…',

  drawerTitle: 'Captain Triage Policies & Scope',
  drawerClose: 'Close',
  drawerL0Title: 'L0 Hard Gate (Zero-Noise Fast-Track)',
  drawerL0Desc:
    'Only native approvals, input prompts, explicit escalations, or turn failures jump straight to Needs Me.',
  drawerL1Title: (n) => `L1 Learned Triage Policies (${n})`,
  drawerL1Empty:
    'No learned policies yet. Click "Treat as progress, stop asking me" on any decision card to add one.',
  drawerPolicyDelete: 'Delete',
  drawerPolicyActionDigest: 'Archive to log',
  drawerPolicyActionIgnore: 'Ignore',
  drawerPolicyActionDecision: 'Always ask',
  drawerPolicyKindMatter: 'Matter',
  drawerPolicyKindCategory: 'Category',
  drawerPolicyKindKeyword: 'Keyword',
  drawerPolicyKindSource: 'Source',
  drawerExclusionsTitle: 'Matter Exclusions',
  drawerExclusionsDesc:
    '"Mute upstream" silences alerts while allowing manual routing; "Isolate" hides the matter completely.',
  exclusionNormal: 'Managed',
  exclusionMuted: 'Mute upstream',
  exclusionIsolated: 'Isolate',
  exclusionAddPlaceholder: 'Enter matter ID…',
  exclusionAddMute: 'Mute',
  exclusionAddIsolate: 'Isolate',
  exclusionEmpty: 'No managed matters yet. Enter a matter ID to configure exclusions.',
  drawerStandaloneTitle: 'Standalone Session Proxy',
  drawerStandaloneDesc:
    'Enabled by default: notifies Captain when unassigned first-level sessions finish or fail in background (live read chats stay quiet).',
  standaloneToggleOn: 'Proxy standalone sessions: On',
  standaloneToggleOff: 'Proxy standalone sessions: Off',
  standaloneGroupsOnlyHint: 'This Captain is restricted to specific Matter groups.',
  standaloneMutePlaceholder: 'Enter standalone session ID to mute…',
  standaloneMuteBtn: 'Mute session',
  standaloneUnmuteBtn: 'Unmute',
  standaloneMutedEmpty: 'No muted standalone sessions.',
  drawerCaptainsTitle: 'Captain Instances',
  drawerCaptainsDesc: 'Header stays minimal with 1 captain; a switcher appears with 2+.',
  drawerNewCaptainPlaceholder: 'New captain name…',
  drawerCreateCaptain: 'Add',
  drawerDeleteCaptain: 'Remove',
  drawerDefaultTag: 'Default',
  drawerHandoverTitle: 'Handover & Slim',
  drawerHandoverDesc:
    'Seamlessly roll the current Captain to a fresh, slim next-generation session while preserving pending inbox items, routes, policies, and 1-hop redirects.',
  drawerHandoverGenMeta: (gen, agent, model) =>
    model ? `Current Gen ${gen} · ${agent} (${model})` : `Current Gen ${gen} · ${agent}`,
  drawerHandoverSummaryPlaceholder: 'Optional handover note…',
  drawerHandoverBtn: 'Handover & Slim',
  drawerHandoverConfirmTitle: 'Hand over Captain to the next generation?',
  drawerHandoverConfirmDesc:
    'The new generation receives a compact handover brief and switches into view; all pending decisions and policies stay intact.',
  drawerHandoverConfirmBtn: 'Confirm Handover',
  drawerHandoverCancelBtn: 'Cancel',
  drawerHandoverRunning: 'Handing over…',
  drawerHandoverForceLabel: 'Force handover (bypass quiet-window check)',
  toastCaptainHandedOver: (gen) => `Captain handed over to Gen ${gen}`,

  mattersNotInstalled: 'Matters plugin is not installed. Routing and isolation are unavailable.',
  mattersDisabled: 'Matters plugin is disabled. Enable it to unlock routing and isolation.',
  mattersRestartRequired: 'Matters state changed. Restart server to apply.',
  mattersIncompatible: 'Installed Matters version is incompatible.',
  mattersUnavailable: 'Matters plugin is currently unavailable.',
  mattersInstallBtn: 'Install Matters',
  mattersEnableBtn: 'Enable Matters',
  mattersAdminOnlyHint: 'Ask a workspace administrator to enable Matters in Plugins.',

  toastCaptainStarted: 'Captain is ready',
  toastCaptainDeleted: 'Captain removed',
  toastDecisionSent: 'Decision delivered to matter lead',
  toastCaptainReplied: 'Sent back to Captain',
  toastDismissed: 'Marked as read & closed',
  toastDelegated: 'Sent to Captain to triage',
  toastLearnProgress: 'Saved triage policy and archived to Daily Log',
  toastRouteSent: 'Delivered directly to matter lead and switched back to Captain',
  toastChoiceResolved: 'Selection confirmed and dispatched',
  toastPolicyDeleted: 'Triage policy deleted',
  toastMuted: 'Matter set to mute upstream',
  toastIsolated: 'Matter isolated completely',
  toastRestored: 'Matter restored to managed scope',
  previewUnavailable: 'In-place preview drawer is unavailable in this host version.',
  locateUnavailable: 'Could not find the anchored message in this conversation.',
  receiptLearnProgress: (label) => `Policy saved · future "${label}" updates go to Daily Log`,
  receiptDismissed: (label) => `Dismissed "${label}"`,
};

export function getCaptainCopy(locale: CaptainLocale): CaptainCopy {
  return locale === 'en' ? EN : ZH;
}
