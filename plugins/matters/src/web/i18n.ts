/**
 * Bilingual copy for the retroactive matter organization UX.
 * The matters plugin has no shared i18n dictionary; new/changed strings live here so
 * terminology (observe-only vs auto-callback) stays consistent across modal/drawer/header.
 */

export type MatterCopyMode = 'group' | 'observe' | 'auto';

const copy = {
  zh: {
    headerEntry: '事项',
    headerEntryTitle: '事项与归属管理',
    promote: {
      title: '以此会话为主控新建事项',
      subtitle: '建事项的同时，可一步勾选归入已有会话并选择托管方式。',
      nameLabel: '事项名称',
      namePlaceholder: '例如：广告审核平台调研整理',
      summaryLabel: '事项说明（可选）',
      summaryPlaceholder: '背景、目标或验收标准…',
      parentLabel: '父事项（可选）',
      parentNone: '顶层事项',
      leadChip: '主控会话',
      candidatesTitle: '追认归入已有会话',
      candidatesHint:
        '默认列出近期同设备/同项目或尚未归属事项的会话；勾选后将按下方托管方式一步整理。',
      searchPlaceholder: '搜索会话标题、目录或运行时…',
      candidatesEmpty: '没有可归入的其他会话',
      selectAll: '全选当前列表',
      clearSelection: '清空选择',
      selectedCount: '已选 {n} 个会话',
      assignedElsewhere: '已归入：{matter}',
      modeLabel: '选中会话的托管方式',
      modeGroup: '仅归入分组（不建托管）',
      modeGroupDesc: '只建立归属关系，不建托管单、不注入协作上下文、不产生任何回调。',
      modeObserve: '观察型托管（推荐）',
      modeObserveDesc: '展示上下级进度与状态；绝不自动回调主控，也不打断运行中或等待审批的会话。',
      modeAuto: '自动推进托管',
      modeAutoDesc: '子会话完成或需介入时自动回调主控，推进验收与打回迭代。',
      activeSafetyNote:
        '选中的会话中有运行中或等待审批的会话；建议使用观察型托管，避免自动唤醒改变其当前审批工作流。',
      submit: '创建并一步整理',
      submitting: '正在创建并归入…',
      cancel: '取消',
      createFailed: '创建事项失败',
      assignFailed: '部分会话归入失败',
      defaultGoal: '追认归入的既有会话：同步进展、结论与阻塞。',
      partialWarning:
        '已创建事项，但有 {failed}/{total} 个会话归入或托管绑定失败，可在事项成员页重试。',
    },
    members: {
      bindObserve: '绑定为观察型子任务',
      bindAuto: '绑定为自动回调子任务',
      bindObserveTitle: '建立观察型托管：只同步进度，不自动回调主控',
      bindAutoTitle: '建立自动推进托管：子任务完成时自动回调主控',
      boundObserve: '已建立观察型托管',
      boundAuto: '已建立自动回调托管',
      bindFailed: '绑定托管失败',
      defaultGoal: '同步该成员会话的进展、结论与阻塞。',
      emptyGuideTitle: '已有 {n} 个成员会话，但还没有托管关系',
      emptyGuideBody:
        '成员已归入分组，却还没有上下级托管记录。可一键把成员绑定到当前唯一主控，或在每行单独选择观察型 / 自动回调。',
      bindAllObserve: '全部绑定为观察型子任务',
      bindAllAuto: '全部绑定为自动回调子任务',
      bindAllDone: '已批量绑定 {n} 个成员',
      bindAllFailed: '部分成员绑定失败',
      binding: '绑定中…',
      statusObserve: '观察型托管中',
      statusAuto: '自动回调托管中',
      manualBind: '手动绑定',
      noUniqueLead: '当前事项没有唯一主控，已保留手动选择主控的绑定表单。',
      manualTitle: '建立托管关系（手动选择主控与子会话）',
      goBindMembers: '去成员页一键绑定',
      boardTitle: '托管任务板（支持多主控递归托管）',
      boardEmpty:
        '暂无托管任务。可在上方成员行一键绑定为子任务，或由主控通过 matter_dispatch 派发，也可在下方手动建立托管关系。',
    },
  },
  en: {
    headerEntry: 'Matter',
    headerEntryTitle: 'Matter & membership',
    promote: {
      title: 'Start a matter with this session as lead',
      subtitle:
        'Create the matter and retroactively add existing sessions in one step, with a delegation mode for each.',
      nameLabel: 'Matter name',
      namePlaceholder: 'e.g. Ad-review platform research',
      summaryLabel: 'Description (optional)',
      summaryPlaceholder: 'Background, goal or acceptance criteria…',
      parentLabel: 'Parent matter (optional)',
      parentNone: 'Top-level matter',
      leadChip: 'Lead session',
      candidatesTitle: 'Retroactively add existing sessions',
      candidatesHint:
        'Recent sessions on the same device/project or not yet in a matter are listed first. Selected sessions are organized with the mode below.',
      searchPlaceholder: 'Search title, folder or runtime…',
      candidatesEmpty: 'No other sessions available to add',
      selectAll: 'Select all in list',
      clearSelection: 'Clear selection',
      selectedCount: '{n} session(s) selected',
      assignedElsewhere: 'In: {matter}',
      modeLabel: 'Delegation mode for selected sessions',
      modeGroup: 'Group only (no delegation)',
      modeGroupDesc: 'Membership only: no delegation record, no context injection, no callbacks.',
      modeObserve: 'Observe-only delegation (recommended)',
      modeObserveDesc:
        'Shows hierarchy and progress; never auto-calls back the lead or interrupts running/approval sessions.',
      modeAuto: 'Auto-callback delegation',
      modeAutoDesc:
        'Automatically wakes the lead when a child finishes or needs input, for review and rework.',
      activeSafetyNote:
        'Some selected sessions are running or awaiting approval. Observe-only is recommended to avoid changing their approval workflow.',
      submit: 'Create & organize now',
      submitting: 'Creating and adding…',
      cancel: 'Cancel',
      createFailed: 'Failed to create matter',
      assignFailed: 'Some sessions could not be added',
      defaultGoal: 'Retroactively organized session: sync progress, outcomes and blockers.',
      partialWarning:
        'Matter created, but {failed}/{total} session(s) failed to join or bind. Retry from the Members tab.',
    },
    members: {
      bindObserve: 'Bind as observe-only subtask',
      bindAuto: 'Bind as auto-callback subtask',
      bindObserveTitle: 'Create observe-only delegation: progress only, no auto-callback',
      bindAutoTitle: 'Create auto-callback delegation: wake lead when the child finishes',
      boundObserve: 'Observe-only delegation created',
      boundAuto: 'Auto-callback delegation created',
      bindFailed: 'Failed to bind delegation',
      defaultGoal: 'Sync this member session’s progress, outcomes and blockers.',
      emptyGuideTitle: '{n} member session(s) but no delegations yet',
      emptyGuideBody:
        'Members are in the group but lack parent-child delegation records. Bind them to the unique lead in one click, or choose observe-only / auto-callback per row.',
      bindAllObserve: 'Bind all as observe-only',
      bindAllAuto: 'Bind all with auto-callback',
      bindAllDone: 'Bound {n} member(s)',
      bindAllFailed: 'Some members could not be bound',
      binding: 'Binding…',
      statusObserve: 'Observe-only delegation',
      statusAuto: 'Auto-callback delegation',
      manualBind: 'Manual bind',
      noUniqueLead: 'This matter has no unique lead; use the manual form to pick a supervisor.',
      manualTitle: 'Create delegation (pick supervisor & child manually)',
      goBindMembers: 'Bind members now',
      boardTitle: 'Delegation board (multi-lead recursive)',
      boardEmpty:
        'No delegations yet. Bind members as subtasks from the rows above, dispatch via matter_dispatch, or create a delegation manually below.',
    },
  },
} as const;

type DeepString<T> = {
  [K in keyof T]: T[K] extends string ? string : DeepString<T[K]>;
};

export type MatterCopy = DeepString<(typeof copy)['zh']>;

export function mc(isEn: boolean): MatterCopy {
  return (isEn ? copy.en : copy.zh) as MatterCopy;
}

export function formatCopy(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    key in vars ? String(vars[key]) : `{${key}}`,
  );
}
