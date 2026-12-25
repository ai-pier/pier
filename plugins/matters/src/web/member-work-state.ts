import type { MatterSessionRole, MatterSessionWorkState } from '../model.ts';

export interface MemberWorkStateOption {
  readonly value: MatterSessionWorkState;
  readonly label: string;
}

const COORDINATOR_WORK_STATE_OPTIONS: readonly MemberWorkStateOption[] = [
  { value: 'active', label: '活跃' },
  { value: 'archived', label: '已归档' },
];

const MEMBER_WORK_STATE_OPTIONS: readonly MemberWorkStateOption[] = [
  { value: 'active', label: '活跃' },
  { value: 'done', label: '已完成' },
  { value: 'archived', label: '已归档' },
];

export function getMemberNoteWorkStateOptions(
  role: MatterSessionRole,
): readonly MemberWorkStateOption[] {
  return role === 'coordinator' ? COORDINATOR_WORK_STATE_OPTIONS : MEMBER_WORK_STATE_OPTIONS;
}

export function normalizeMemberWorkState(
  role: MatterSessionRole,
  workState: MatterSessionWorkState,
): MatterSessionWorkState {
  return role === 'coordinator' && workState === 'done' ? 'active' : workState;
}

export function formatMemberWorkStateBadge(
  role: MatterSessionRole,
  workState: MatterSessionWorkState,
): string | null {
  if (workState === 'archived') return '已归档';
  if (workState === 'done' && role !== 'coordinator') return '已完成';
  return null;
}
