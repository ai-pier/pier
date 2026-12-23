import type {
  BriefingAuditRecord,
  BriefingAvailableGroup,
  BriefingConfig,
  BriefingCoordinator,
  BriefingCoordinatorCreateInput,
  BriefingCoordinatorPatch,
  BriefingCoordinatorScope,
  BriefingCoordinatorSummary,
  BriefingCounts,
  BriefingItem,
  BriefingMemoryEntry,
  BriefingOnboardingHint,
  BriefingPriority,
  BriefingStatusSnapshot,
} from '../model.ts';
import { formatCoordinatorScopeLabel } from '../coordinator-scope.ts';

export type ViewGroupMode = 'priority' | 'group';

export { formatCoordinatorScopeLabel };

export type {
  BriefingAuditRecord,
  BriefingAvailableGroup,
  BriefingConfig,
  BriefingCoordinator,
  BriefingCoordinatorCreateInput,
  BriefingCoordinatorPatch,
  BriefingCoordinatorScope,
  BriefingCoordinatorSummary,
  BriefingCounts,
  BriefingItem,
  BriefingMemoryEntry,
  BriefingOnboardingHint,
  BriefingPriority,
  BriefingStatusSnapshot,
};

export function pick(isEn: boolean, zh: string, en: string): string {
  return isEn ? en : zh;
}

export function formatShortTime(iso: string | undefined, isEn: boolean): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

export function priorityMeta(
  priority: BriefingPriority,
  isEn: boolean,
): { badge: string; label: string; tone: string } {
  switch (priority) {
    case 'urgent':
      return {
        badge: '🔴',
        label: pick(isEn, '待你拍板 / 审批 / 缺输入', 'Needs Decision / Approval'),
        tone: 'urgent',
      };
    case 'failed':
      return {
        badge: '⚠️',
        label: pick(isEn, '失败 / 疑似卡死', 'Failed / Stalled'),
        tone: 'failed',
      };
    case 'review':
      return {
        badge: '🟡',
        label: pick(isEn, '已完成待验收 / 下一步确认', 'Ready for Review'),
        tone: 'review',
      };
    case 'digest':
      return {
        badge: '📋',
        label: pick(isEn, '进展简报（不占红点）', 'Progress Digest (No Badge)'),
        tone: 'digest',
      };
  }
}

export function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = (n: number) =>
    Math.floor(Math.random() * n)
      .toString(16)
      .padStart(4, '0');
  return `${hex(0xffff)}${hex(0xffff)}-${hex(0xffff)}-4${hex(0x0fff).slice(1)}-a${hex(0x0fff).slice(1)}-${hex(0xffff)}${hex(0xffff)}${hex(0xffff)}`;
}
