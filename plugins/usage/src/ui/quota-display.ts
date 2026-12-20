import type { QuotaView, QuotaWindow } from '@ai-pier/core';
import type { UsageLocale } from './format.ts';
import { quotaFailureLabel, quotaUnavailableLabel } from './quota-format.ts';

/**
 * Presentation-only view models for the redesigned quota surface. The source
 * of truth stays `QuotaView`; these helpers only translate owner IDs and
 * timestamps into the calm, business-facing copy shown by default. Raw IDs and
 * ISO strings remain available in the diagnostic disclosure.
 */

const GENERIC_ACRONYMS = new Set([
  'api',
  'cli',
  'gpt',
  'llm',
  'sdk',
  'mcp',
  'id',
  'url',
  'ui',
  'json',
  'csv',
  'oauth',
  'sso',
  'sql',
  'http',
  'https',
]);

const HASH_SEGMENT = /^[0-9a-f]{8,}$/i;

/**
 * Humanize a source-owned channel slug without hardcoding product names.
 * `agy-app` -> `Agy App`, `claude-code` -> `Claude Code`, `codex` -> `Codex`.
 * Hash-like segments (profile fingerprints) are dropped so an ID never leaks
 * into the primary title through this fallback.
 */
export function humanizeChannelName(raw: string): string {
  const words = raw
    .replace(/[._]+/g, '-')
    .split(/[\s-]+/)
    .map((word) => word.trim())
    .filter(Boolean)
    .filter((word) => !HASH_SEGMENT.test(word));
  if (words.length === 0) return raw.trim() || '—';
  return words
    .map((word) => {
      const lower = word.toLowerCase();
      if (GENERIC_ACRONYMS.has(lower)) return lower.toUpperCase();
      if (word.length > 2 && word === word.toUpperCase() && /^[A-Z0-9]+$/.test(word)) {
        return word;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

/** Canonical channel name from the source-owned owner identity. */
export function quotaChannelName(view: QuotaView): string {
  return view.target.owner.kind === 'runtime'
    ? humanizeChannelName(view.target.owner.agent)
    : humanizeChannelName(view.target.owner.providerId);
}

export function quotaPlanBadge(view: QuotaView): string | undefined {
  const snapshot = view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
  return snapshot?.plan?.label ?? snapshot?.plan?.id ?? undefined;
}

export function quotaWindowTone(remainingPercent: number): 'good' | 'warning' | 'critical' {
  if (remainingPercent > 30) return 'good';
  if (remainingPercent >= 10) return 'warning';
  return 'critical';
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localTime(iso: string, locale: UsageLocale): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function shortDate(iso: string, locale: UsageLocale): string {
  const date = new Date(iso);
  if (locale === 'en') {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Human reset hint: near windows read as a countdown ("约 4 小时后重置"),
 * farther ones as a local calendar time ("12-21 11:30 重置").
 */
export function formatResetShort(
  resetIso: string | undefined,
  now: number,
  locale: UsageLocale,
): string {
  const en = locale === 'en';
  if (!resetIso) return en ? 'Reset time unknown' : '重置时间未知';
  const ms = Date.parse(resetIso) - now;
  if (!Number.isFinite(ms)) return en ? 'Reset time unknown' : '重置时间未知';
  if (ms <= 0) return en ? 'Awaiting new reading' : '等待新额度刷新';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) {
    return en ? `Resets in ~${Math.max(1, minutes)}m` : `约 ${Math.max(1, minutes)} 分钟后重置`;
  }
  const hours = Math.ceil(ms / 3_600_000);
  if (hours < 24) {
    return en ? `Resets in ~${hours}h` : `约 ${hours} 小时后重置`;
  }
  return en
    ? `Resets ${shortDate(resetIso, locale)} ${localTime(resetIso, locale)}`
    : `${shortDate(resetIso, locale)} ${localTime(resetIso, locale)} 重置`;
}

/** Relative update time with a local clock fallback for older observations. */
export function formatUpdatedAgo(
  iso: string | undefined,
  now: number,
  locale: UsageLocale,
): string {
  const en = locale === 'en';
  if (!iso) return en ? 'Not observed yet' : '尚未观测';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return en ? 'Unknown time' : '时间未知';
  const diffSec = Math.max(0, Math.floor((now - parsed) / 1000));
  if (diffSec < 60) return en ? 'Updated just now' : '刚刚更新';
  const minutes = Math.floor(diffSec / 60);
  if (minutes < 60) return en ? `Updated ${minutes}m ago` : `${minutes} 分钟前更新`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return en ? `Updated ${hours}h ago` : `${hours} 小时前更新`;
  const date = new Date(parsed);
  const nowDate = new Date(now);
  const yesterday = new Date(nowDate);
  yesterday.setDate(nowDate.getDate() - 1);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const time = localTime(iso, locale);
  if (sameDay(date, yesterday)) return en ? `Yesterday ${time}` : `昨天 ${time}`;
  return en
    ? `Updated ${shortDate(iso, locale)} ${time}`
    : `${shortDate(iso, locale)} ${time} 更新`;
}

/**
 * Card placement tier. Real snapshots and actionable states stay in the main
 * grid; stable capability gaps and never-read channels collapse into the
 * secondary "other channels" disclosure.
 */
export type QuotaCardTier = 'quota' | 'attention' | 'quiet';

export function quotaCardTier(view: QuotaView): QuotaCardTier {
  if (view.current.kind === 'available' || view.lastSnapshot) return 'quota';
  if (view.current.kind === 'failed') return 'attention';
  if (view.current.reason === 'unsupported' || view.current.reason === 'not-observed') {
    return 'quiet';
  }
  if (view.current.reason === 'not-subscription') return 'quiet';
  return 'attention';
}

export type QuotaStatusTone = 'fresh' | 'stale' | 'warn' | 'err' | 'neutral';

export interface QuotaStatusView {
  tone: QuotaStatusTone;
  label: string;
  /** Raw machine code, only rendered inside the diagnostic disclosure. */
  code?: string;
}

/** Business-friendly status line. Never surfaces raw enum codes to users. */
export function quotaStatusView(
  view: QuotaView,
  now: number,
  locale: UsageLocale,
): QuotaStatusView | undefined {
  const en = locale === 'en';
  if (view.current.kind === 'failed') {
    return {
      tone: 'err',
      label: quotaFailureLabel(view.current.code, locale),
      code: view.current.code,
    };
  }
  if (view.current.kind === 'unavailable') {
    return {
      tone: view.current.reason === 'unsupported' ? 'neutral' : 'warn',
      label: quotaUnavailableLabel(view.current.reason, locale),
      code: view.current.reason,
    };
  }
  const snapshot = view.current.snapshot;
  if (view.freshness === 'stale') {
    return {
      tone: 'stale',
      label: en ? 'Data is older · tap to refresh' : '数据较旧 · 点击刷新',
    };
  }
  return {
    tone: 'fresh',
    label: formatUpdatedAgo(snapshot.observedAt, now, locale),
  };
}

/** Up to four primary windows, with the remainder behind an explicit expand. */
export const PRIMARY_WINDOW_LIMIT = 4;

export function visiblePrimaryWindows(windows: readonly QuotaWindow[]): {
  primary: readonly QuotaWindow[];
  extraCount: number;
} {
  if (windows.length <= PRIMARY_WINDOW_LIMIT) return { primary: windows, extraCount: 0 };
  return {
    primary: windows.slice(0, PRIMARY_WINDOW_LIMIT),
    extraCount: windows.length - PRIMARY_WINDOW_LIMIT,
  };
}

/** Most constrained percent window drives the card's headline percentage. */
export function headlineWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  return windows
    .filter((window) => window.metric.kind === 'percent')
    .toSorted((a, b) => {
      if (a.metric.kind !== 'percent' || b.metric.kind !== 'percent') return 0;
      return a.metric.remainingPercent - b.metric.remainingPercent;
    })[0];
}
