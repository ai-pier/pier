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

export function formatWaitingAge(item: BriefingItem, isEn: boolean): string | null {
  const rawAt =
    typeof item.metadata?.attentionAt === 'string' && item.metadata.attentionAt.trim()
      ? item.metadata.attentionAt
      : item.createdAt;
  const ms = Date.parse(rawAt);
  if (!Number.isFinite(ms)) return null;
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return pick(isEn, '刚刚', 'Just now');
  if (diffMin < 60) return pick(isEn, `已等 ${diffMin} 分钟`, `${diffMin}m waiting`);
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return pick(isEn, `已等 ${hours} 小时`, `${hours}h waiting`);
  const days = Math.floor(hours / 24);
  return pick(isEn, `已等 ${days} 天`, `${days}d waiting`);
}

export function reasonBadgeMeta(
  reason: string,
  priority: BriefingPriority,
  isEn: boolean,
): { text: string; tone: 'danger' | 'attention' | 'mesh' | 'muted' } {
  switch (reason) {
    case 'waiting-approval':
    case 'approval.requested':
      return { text: pick(isEn, '待审批', 'Approval'), tone: 'danger' };
    case 'waiting-input':
      return { text: pick(isEn, '待回复', 'Needs Reply'), tone: 'danger' };
    case 'needs-human':
      return { text: pick(isEn, '待拍板', 'Decision'), tone: 'danger' };
    case 'failed':
    case 'turn.failed':
      return { text: pick(isEn, '执行失败', 'Failed'), tone: 'attention' };
    case 'no_progress':
      return { text: pick(isEn, '疑似卡住', 'Stalled'), tone: 'attention' };
    default:
      if (priority === 'urgent')
        return { text: pick(isEn, '待处理', 'Action Needed'), tone: 'danger' };
      if (priority === 'failed') return { text: pick(isEn, '异常', 'Issue'), tone: 'attention' };
      if (priority === 'review') return { text: pick(isEn, '待验收', 'Review'), tone: 'mesh' };
      return { text: pick(isEn, '进展简报', 'Digest'), tone: 'muted' };
  }
}

export function priorityMeta(
  priority: BriefingPriority,
  isEn: boolean,
): { label: string; tone: string } {
  switch (priority) {
    case 'urgent':
      return {
        label: pick(isEn, '待拍板与审批', 'Decisions & Approvals'),
        tone: 'urgent',
      };
    case 'failed':
      return {
        label: pick(isEn, '异常与阻塞', 'Failures & Stalls'),
        tone: 'failed',
      };
    case 'review':
      return {
        label: pick(isEn, '待验收确认', 'Ready for Review'),
        tone: 'review',
      };
    case 'digest':
      return {
        label: pick(isEn, '进展简报', 'Progress Digest'),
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
