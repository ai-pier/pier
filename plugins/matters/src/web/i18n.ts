/**
 * Bilingual copy for the retroactive matter organization UX.
 * The matters plugin has no shared i18n dictionary; new/changed strings live here so
 * wording for establishing a delegation stays consistent across modal/drawer/header.
 */

const copy = {
  zh: {
    headerEntry: '事项',
    headerEntryTitle: '事项与归属管理',
    promote: {
      title: '以此会话为主控新建事项',
      subtitle: '建事项的同时，可一步勾选归入已有会话，并为所选会话建立托管关系。',
      nameLabel: '事项名称',
      namePlaceholder: '例如：广告审核平台调研整理',
      summaryLabel: '事项说明（可选）',
      summaryPlaceholder: '背景、目标或验收标准…',
      parentLabel: '父事项（可选）',
      parentNone: '顶层事项',
      leadChip: '主控会话',
      candidatesTitle: '追认归入已有会话',
      candidatesHint:
        '默认列出近期同设备/同项目或尚未归属事项的会话；勾选后将归入新事项，开启下方选项可同时建立托管关系。',
      searchPlaceholder: '搜索会话标题、目录或运行时…',
      candidatesEmpty: '没有可归入的其他会话',
      selectAll: '全选当前列表',
      clearSelection: '清空选择',
      selectedCount: '已选 {n} 个会话',
      assignedElsewhere: '已归入：{matter}',
      withDelegationLabel: '同时为所选会话建立托管关系',
      withDelegationHint:
        '建立托管关系后，子会话完成或需要介入时会自动回调主控；取消勾选则仅归入分组。',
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
      bind: '建立托管关系',
      bindTitle: '建立托管关系：子会话进展、结论与阻塞同步给主控，完成或需介入时自动回调',
      bound: '已建立托管关系',
      bindFailed: '建立托管关系失败',
      defaultGoal: '同步该成员会话的进展、结论与阻塞。',
      emptyGuideTitle: '已有 {n} 个成员会话，但还没有托管关系',
      emptyGuideBody:
        '成员已归入分组，却还没有上下级托管记录。可一键把全部成员建立托管关系到主控，也可在每行单独操作。',
      bindAll: '全部建立托管关系',
      bindAllDone: '已为 {n} 个成员建立托管关系',
      bindAllFailed: '部分成员建立托管关系失败',
      binding: '建立中…',
      statusDelegated: '已建立托管关系',
      leadPickerLabel: '选择主控',
      manualBind: '手动建立',
      noUniqueLead: '当前事项没有主控，可在下方手动选择主控与子会话。',
      manualTitle: '建立托管关系（手动选择主控与子会话）',
      goBindMembers: '去成员页一键建立',
      boardTitle: '托管任务板（支持多主控递归托管）',
      boardEmpty:
        '暂无托管任务。可在上方成员行一键建立托管关系，或由主控通过 matter_dispatch 派发，也可在下方手动建立。',
    },
  },
  en: {
    headerEntry: 'Matter',
    headerEntryTitle: 'Matter & membership',
    promote: {
      title: 'Start a matter with this session as lead',
      subtitle:
        'Create the matter and retroactively add existing sessions in one step, with a delegation for selected sessions.',
      nameLabel: 'Matter name',
      namePlaceholder: 'e.g. Ad-review platform research',
      summaryLabel: 'Description (optional)',
      summaryPlaceholder: 'Background, goal or acceptance criteria…',
      parentLabel: 'Parent matter (optional)',
      parentNone: 'Top-level matter',
      leadChip: 'Lead session',
      candidatesTitle: 'Retroactively add existing sessions',
      candidatesHint:
        'Recent sessions on the same device/project or not yet in a matter are listed first. Selected sessions join the new matter; enable the option below to also create delegations.',
      searchPlaceholder: 'Search title, folder or runtime…',
      candidatesEmpty: 'No other sessions available to add',
      selectAll: 'Select all in list',
      clearSelection: 'Clear selection',
      selectedCount: '{n} session(s) selected',
      assignedElsewhere: 'In: {matter}',
      withDelegationLabel: 'Create a delegation for selected sessions',
      withDelegationHint:
        'With a delegation, the lead is automatically called back when a child finishes or needs input. Turn off to join the group only.',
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
      bind: 'Create delegation',
      bindTitle:
        'Create a delegation: sync progress, outcomes and blockers to the lead, with automatic callback when done or needing input',
      bound: 'Delegation created',
      bindFailed: 'Failed to create delegation',
      defaultGoal: 'Sync this member session’s progress, outcomes and blockers.',
      emptyGuideTitle: '{n} member session(s) but no delegations yet',
      emptyGuideBody:
        'Members are in the group but lack parent-child delegation records. Create delegations for all members with one click, or per row.',
      bindAll: 'Create delegations for all',
      bindAllDone: 'Delegations created for {n} member(s)',
      bindAllFailed: 'Some delegations could not be created',
      binding: 'Creating…',
      statusDelegated: 'Delegation active',
      leadPickerLabel: 'Lead',
      manualBind: 'Create manually',
      noUniqueLead: 'This matter has no lead; pick a supervisor and child manually below.',
      manualTitle: 'Create delegation (pick supervisor & child manually)',
      goBindMembers: 'Create delegations from Members',
      boardTitle: 'Delegation board (multi-lead recursive)',
      boardEmpty:
        'No delegations yet. Create them from member rows above, dispatch via matter_dispatch, or create one manually below.',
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
