import type { WorldSnapshot, WorldWorker } from './model.ts';

export const WORLD_MAX_BUILDING_DETAIL_SESSIONS = 80;

export interface WorldBuildingSessionsResponse {
  groupKey: string;
  totalSessions: number;
  truncated: boolean;
  counts: {
    leads: number;
    attention: number;
    working: number;
    unread: number;
    cooldown: number;
    queued: number;
  };
  workers: WorldWorker[];
}

const BOILERPLATE_DELIVERY_RE = /^(turn delivered|approval cleared|completed via [a-z0-9_.:/-]+)$/i;

/**
 * Returns true only for human-readable task/focus summaries, filtering out legacy
 * synthetic fallback strings like `Turn delivered` or `Completed via call_mcp_tool`.
 */
export function isMeaningfulDeliverySummary(summary: string | undefined): boolean {
  const clean = summary?.trim() ?? '';
  if (clean.length < 2) return false;
  return !BOILERPLATE_DELIVERY_RE.test(clean);
}

/**
 * Formats a concise human-readable relative timestamp (`刚刚`, `3分钟前`, `2小时前`, `3天前`)
 * matching non-gamified Pier session recency cues.
 */
export function formatRelativeTime(iso: string | undefined, nowMs: number, isEn: boolean): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMs = Math.max(0, nowMs - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return isEn ? 'just now' : '刚刚';
  if (mins < 60) return isEn ? `${mins}m ago` : `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return isEn ? `${hours}h ago` : `${hours}小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return isEn ? `${days}d ago` : `${days}天前`;
  const months = Math.floor(days / 30);
  return isEn ? `${months}mo ago` : `${months}个月前`;
}

export type WorldScopeMode = 'leads' | 'active' | 'all';
export type WorldQuickDrawerTab = 'ready' | 'attention' | 'leads' | 'active';

const WORLD_SCOPE_STORAGE_KEY = 'pier.world.scope.v1';

export function readSavedWorldScope(): WorldScopeMode | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(WORLD_SCOPE_STORAGE_KEY);
    return raw === 'leads' || raw === 'active' || raw === 'all' ? raw : null;
  } catch {
    return null;
  }
}

export function writeSavedWorldScope(scope: WorldScopeMode): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(WORLD_SCOPE_STORAGE_KEY, scope);
  } catch {
    // Storage may be disabled in private browsing contexts
  }
}

/**
 * Resolves the active map scope while dynamically respecting whether an optional
 * session-topology/lead provider plugin is currently enabled or disabled.
 */
export function resolveEffectiveWorldScope(
  hasLeadRoles: boolean,
  savedOrOverride: WorldScopeMode | null,
): WorldScopeMode {
  if (!hasLeadRoles) {
    return savedOrOverride === 'all' ? 'all' : 'active';
  }
  if (savedOrOverride === 'all') return 'all';
  return 'leads';
}

/** Clamps the quick-drawer tab when topology/lead roles are dynamically disabled. */
export function resolveEffectiveReadyTab(
  hasLeadRoles: boolean,
  tab: WorldQuickDrawerTab | null,
): WorldQuickDrawerTab | null {
  if (tab === null) return null;
  if (!hasLeadRoles && tab === 'leads') return 'active';
  if (hasLeadRoles && tab === 'active') return 'leads';
  return tab;
}

/**
 * Filters displayed map buildings & workers for Lead-First (`leads`), `active`, or `all` scopes.
 * In `leads` mode, non-lead sub-workers and their cooldown/queue indicators are strictly excluded
 * from map rendering and lead-scoped totals so non-leads never leak into Lead-Only mode.
 */
export function filterSnapshotByScope(
  snapshot: WorldSnapshot | null,
  scope: WorldScopeMode,
): WorldSnapshot | null {
  if (!snapshot) return null;
  if (scope === 'leads') {
    const withLeads = snapshot.buildings
      .filter((b) => b.kind !== 'overflow' && b.workers.some((w) => w.role === 'lead'))
      .map((b) => {
        const leadWorkers = b.workers.filter((w) => w.role === 'lead');
        const activeCount = leadWorkers.filter((w) => w.state === 'working').length;
        const attentionCount = leadWorkers.filter(
          (w) => w.state === 'approval' || w.hasAttention,
        ).length;
        const cooldownLeads = leadWorkers.filter((w) => w.state === 'cooldown');
        const queuedCount = leadWorkers.reduce((sum, w) => sum + w.queuedCount, 0);
        const earliestCooldownResetAt = cooldownLeads
          .map((w) => w.cooldownResetsAt)
          .filter((v): v is string => Boolean(v))
          .sort()[0];
        const status: typeof b.status =
          attentionCount > 0
            ? 'attention'
            : cooldownLeads.length > 0
              ? 'cooldown'
              : activeCount > 0
                ? 'active'
                : 'idle';
        return {
          ...b,
          leadWorker: leadWorkers[0] ?? b.leadWorker,
          workers: leadWorkers,
          activeCount,
          attentionCount,
          queuedCount,
          cooldownCount: cooldownLeads.length,
          earliestCooldownResetAt,
          status,
        };
      });

    const leadWorkersAll = withLeads.flatMap((b) => b.workers);
    return {
      ...snapshot,
      buildings: withLeads,
      totals: {
        ...snapshot.totals,
        renderedBuildings: withLeads.length,
        renderedWorkers: leadWorkersAll.length,
        activeWorkers: leadWorkersAll.filter((w) => w.state === 'working').length,
        // Keep global pending-approval count visible in HUD so blocked child approvals are never silently missed.
        attentionCount: snapshot.totals.attentionCount,
        queuedMessages: leadWorkersAll.reduce((s, w) => s + w.queuedCount, 0),
        cooldownReactors: leadWorkersAll.filter((w) => w.state === 'cooldown').length,
        leadCount: leadWorkersAll.length,
        workingLeads: leadWorkersAll.filter((w) => w.state === 'working').length,
        unreadLeads: leadWorkersAll.filter((w) => Boolean(w.unread) && w.state !== 'working')
          .length,
      },
    };
  }
  if (scope === 'all') return snapshot;
  const lively = snapshot.buildings.filter(
    (b) =>
      b.kind !== 'overflow' &&
      (b.activeCount > 0 ||
        b.attentionCount > 0 ||
        b.queuedCount > 0 ||
        b.cooldownCount > 0 ||
        b.workers.some((w) => w.role === 'lead' && w.unread)),
  );
  return { ...snapshot, buildings: lively.length > 0 ? lively : snapshot.buildings.slice(0, 6) };
}
