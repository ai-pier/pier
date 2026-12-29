import type { Session } from '@ai-pier/core';
import type {
  BriefingAuditRecord,
  BriefingAvailableGroup,
  BriefingBucket,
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
  BriefingQueueSnapshot,
  BriefingStatusSnapshot,
  InboxFilterRule,
  InboxFilterRuleCreateInput,
  InboxFilterRulePatch,
  InboxRuleAction,
  InboxRuleSourceMode,
  InboxSourceRole,
} from '../model.ts';
import { formatCoordinatorScopeLabel } from '../coordinator-scope.ts';

export type InboxTab = 'pending' | 'filtered' | 'done';

export { formatCoordinatorScopeLabel };

export type {
  BriefingAuditRecord,
  BriefingAvailableGroup,
  BriefingBucket,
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
  BriefingQueueSnapshot,
  BriefingStatusSnapshot,
  InboxFilterRule,
  InboxFilterRuleCreateInput,
  InboxFilterRulePatch,
  InboxRuleAction,
  InboxRuleSourceMode,
  InboxSourceRole,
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
  } catch (err) {
    console.warn(
      '[pier.briefing] Failed to format timestamp:',
      err instanceof Error ? err.message : String(err),
    );
    return iso;
  }
}

export function formatRelativeTime(iso: string | undefined, isEn: boolean): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return pick(isEn, '刚刚', 'Just now');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return pick(isEn, `${diffMin} 分钟前`, `${diffMin}m ago`);
  const hours = Math.floor(diffMin / 60);
  if (hours < 24) return pick(isEn, `${hours} 小时前`, `${hours}h ago`);
  const days = Math.floor(hours / 24);
  return pick(isEn, `${days} 天前`, `${days}d ago`);
}

export function bucketMeta(
  bucket: BriefingBucket,
  isEn: boolean,
): { label: string; tone: 'danger' | 'attention' | 'muted' | 'running' } {
  switch (bucket) {
    case 'action_needed':
      return { label: pick(isEn, '待我处理', 'Action Needed'), tone: 'danger' };
    case 'review':
      return { label: pick(isEn, '待过目', 'Review'), tone: 'attention' };
    case 'filtered':
      return { label: pick(isEn, '已过滤', 'Filtered'), tone: 'muted' };
    case 'auto_handled':
      return { label: pick(isEn, '已代办', 'Auto-Handled'), tone: 'running' };
  }
}

export function deriveMemoryKey(title: string, existingKeys: ReadonlySet<string>): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const base = slug.length >= 2 ? slug : `pref-${Date.now().toString(36).slice(-6)}`;
  if (!existingKeys.has(base)) return base;
  let suffix = 2;
  while (suffix < 10_000) {
    const tag = `-${suffix}`;
    const candidate = `${base.slice(0, Math.max(1, 64 - tag.length))}${tag}`;
    if (!existingKeys.has(candidate)) return candidate;
    suffix += 1;
  }
  return `pref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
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
        'Non-admin accounts require an online paired device session; bind an existing session or use Settings.',
      ),
    };
  }

  const localSession = active.find((s) => !s.device?.id && Boolean(s.cwd?.trim()));
  if (localSession?.cwd?.trim()) {
    return { cwd: localSession.cwd.trim(), canCreate: true };
  }

  const remote = pickOnlineRemote();
  if (remote) return remote;

  return { canCreate: true };
}
