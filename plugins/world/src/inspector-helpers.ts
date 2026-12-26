import type { WorldWorker } from './model.ts';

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
