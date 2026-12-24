import type { Session } from '@ai-pier/core';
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

export interface BriefingDeviceInfo {
  id: string;
  name: string;
  online: boolean;
}

export interface QuickCreateTarget {
  cwd?: string;
  deviceId?: string;
  deviceName?: string;
  canCreate: boolean;
  blockedReason?: string;
}

/**
 * Resolves an atomic `(deviceId, cwd)` target for 1-click coordinator creation:
 * - Never steals a remote session's `cwd` for Hub-local creation.
 * - For `principalRole === 'user'`, strictly requires an online owned remote device + cwd
 *   so quick-setup never fires a Hub-local call that fails with `device_access_denied`.
 */
export function resolveQuickCreateTarget(input: {
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  principalRole?: 'admin' | 'user';
  isEn: boolean;
}): QuickCreateTarget {
  const active = input.sessions.filter((s) => !s.archived);
  const devices = input.devices ?? [];
  const onlineIds = new Set(devices.filter((d) => d.online).map((d) => d.id));
  const isDeviceOnline = (deviceId: string, sessionOnline?: boolean): boolean =>
    devices.length > 0 ? onlineIds.has(deviceId) : sessionOnline !== false;

  const pickOnlineRemote = (): QuickCreateTarget | undefined => {
    for (const s of active) {
      const devId = s.device?.id?.trim();
      const cwd = s.cwd?.trim();
      if (devId && cwd && isDeviceOnline(devId, s.device?.online)) {
        return {
          deviceId: devId,
          deviceName: s.device?.name || devId,
          cwd,
          canCreate: true,
        };
      }
    }
    return undefined;
  };

  if (input.principalRole === 'user') {
    const remote = pickOnlineRemote();
    if (remote) return remote;
    return {
      canCreate: false,
      blockedReason: pick(
        input.isEn,
        '当前账号需在已配对在线设备上创建会话，请先绑定已有会话或点击「自定义设置…」。',
        'Non-admin accounts require an online paired device session; bind an existing session or use Customize…',
      ),
    };
  }

  const localSession = active.find((s) => !s.device?.id && Boolean(s.cwd?.trim()));
  if (localSession?.cwd?.trim()) {
    return { cwd: localSession.cwd.trim(), canCreate: true };
  }

  const remote = pickOnlineRemote();
  if (remote) return remote;

  // Brand-new local machine with 0 sessions (or only offline remote sessions):
  // omit cwd so the local Hub falls back safely to its own home directory.
  return { canCreate: true };
}
