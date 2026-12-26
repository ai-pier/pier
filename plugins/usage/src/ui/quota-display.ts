import type { QuotaView, QuotaWindow } from '@ai-pier/core';
import { quotaTargetKey } from '../quota-model.ts';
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

/**
 * Single-line compact reset hint for dense quota window cells. Full timestamp
 * stays in the `<time title>` attribute and diagnostics.
 */
export function formatResetCompact(
  resetIso: string | undefined,
  now: number,
  locale: UsageLocale,
): string {
  const en = locale === 'en';
  if (!resetIso) return en ? 'Reset N/A' : '重置未知';
  const ms = Date.parse(resetIso) - now;
  if (!Number.isFinite(ms)) return en ? 'Reset N/A' : '重置未知';
  if (ms <= 0) return en ? 'Pending' : '待刷新';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) {
    const m = Math.max(1, minutes);
    return en ? `~${m}m` : `约${m}m`;
  }
  const hours = Math.ceil(ms / 3_600_000);
  if (hours < 24) {
    return en ? `~${hours}h` : `约${hours}h`;
  }
  return `${shortDate(resetIso, locale)} ${localTime(resetIso, locale)}`;
}

function compactWindowSegment(raw: string, en: boolean): string {
  let text = raw.trim();
  if (!text) return '';
  text = text
    .replace(/\bfive[\s-]+hour(?:\s+limit)?(?:\s+remaining)?\b/gi, '5h')
    .replace(/\b5[\s-]*hours?(?:\s+limit)?(?:\s+remaining)?\b/gi, '5h')
    .replace(/\bweekly(?:\s+limit)?(?:\s+remaining)?\b/gi, en ? 'Weekly' : '周')
    .replace(/\b7[\s-]*days?(?:\s+limit)?(?:\s+remaining)?\b/gi, en ? 'Weekly' : '周')
    .replace(/\bdaily(?:\s+limit)?(?:\s+remaining)?\b/gi, en ? 'Daily' : '日')
    .replace(/\bmonthly(?:\s+limit)?(?:\s+remaining)?\b/gi, en ? 'Monthly' : '月')
    .replace(/\b(\d+)[\s-]+hours?(?:\s+limit)?(?:\s+remaining)?\b/gi, '$1h')
    .replace(/\b(\d+)[\s-]+days?(?:\s+limit)?(?:\s+remaining)?\b/gi, '$1d');

  const withoutLimit = text
    .replace(/\s+limit(?:\s+remaining)?$/i, '')
    .replace(/\s+remaining$/i, '');
  if (withoutLimit.trim()) text = withoutLimit.trim();

  const withoutModels = text.replace(/\s+models$/i, '');
  if (withoutModels.trim()) text = withoutModels.trim();

  text = text.replace(/^(\S+)\s+and\s+(\S+)$/i, '$1/$2');
  return text.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Compact display label for tight quota window cells (e.g. 2-column mobile
 * grids). Preserves semantic meaning with generic period/noun rules and zero
 * vendor-specific hardcoding; callers keep the full `window.label` in `title`
 * and diagnostics.
 */
export function compactWindowLabel(label: string, locale: UsageLocale): string {
  const trimmed = label.trim();
  if (!trimmed) return '';
  const en = locale === 'en';
  const segments = trimmed
    .split(/\s*[·•]\s*/)
    .map((segment) => compactWindowSegment(segment, en))
    .filter(Boolean);
  return segments.length > 0 ? segments.join(' · ') : trimmed;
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

/** Most constrained active percent window drives the card's headline percentage. */
export function headlineWindow(windows: readonly QuotaWindow[]): QuotaWindow | undefined {
  return windows
    .filter((window) => window.metric.kind === 'percent' && window.state !== 'disabled')
    .toSorted((a, b) => {
      if (a.metric.kind !== 'percent' || b.metric.kind !== 'percent') return 0;
      return a.metric.remainingPercent - b.metric.remainingPercent;
    })[0];
}

export interface QuotaCardGroup {
  key: string;
  primary: QuotaView;
  members: readonly QuotaView[];
}

function isScopeUnverifiedView(view: QuotaView): boolean {
  return view.current.kind === 'unavailable' && view.current.reason === 'scope-unverified';
}

/**
 * Only views backed by a server-verified identical runtime account scope on the
 * same device are eligible to share a card. Any `scope-unverified` view (even if
 * carrying a stale historical `lastSnapshot`) stays strictly isolated.
 */
export function sharedQuotaPoolKey(view: QuotaView): string | undefined {
  if (view.target.owner.kind !== 'runtime') return undefined;
  if (isScopeUnverifiedView(view)) return undefined;
  return `${view.target.deviceId}\0${view.target.quotaScopeId}\0${view.target.accountGeneration}`;
}

function viewRank(view: QuotaView): number {
  if (view.current.kind === 'available') return view.freshness === 'fresh' ? 4 : 3;
  if (view.lastSnapshot) return 2;
  return quotaCardTier(view) === 'attention' ? 1 : 0;
}

function viewObservationMs(view: QuotaView): number {
  const iso =
    (view.current.kind === 'available'
      ? view.current.snapshot.observedAt
      : view.lastSnapshot?.observedAt) ?? view.fetchedAt;
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : -1;
}

function viewFetchedMs(view: QuotaView): number {
  const parsed = view.fetchedAt ? Date.parse(view.fetchedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : -1;
}

function ownerIdForSort(view: QuotaView): string {
  return view.target.owner.kind === 'runtime'
    ? view.target.owner.agent
    : view.target.owner.providerId;
}

function pickPrimaryView(members: readonly QuotaView[]): QuotaView {
  return members.toSorted((a, b) => {
    const rankDiff = viewRank(b) - viewRank(a);
    if (rankDiff !== 0) return rankDiff;
    const obsDiff = viewObservationMs(b) - viewObservationMs(a);
    if (obsDiff !== 0) return obsDiff;
    const fetchedDiff = viewFetchedMs(b) - viewFetchedMs(a);
    if (fetchedDiff !== 0) return fetchedDiff;
    const ownerA = ownerIdForSort(a);
    const ownerB = ownerIdForSort(b);
    return ownerA.length - ownerB.length || ownerA.localeCompare(ownerB);
  })[0]!;
}

/**
 * Collapse same-device runtime views that share a server-verified account pool
 * (`quotaScopeId` + `accountGeneration`) into one card group. Distinct accounts
 * or unverified views always stay separate.
 */
export function groupSharedQuotaViews(views: readonly QuotaView[]): QuotaCardGroup[] {
  const buckets = new Map<string, QuotaView[]>();
  const order: string[] = [];
  for (const view of views) {
    const poolKey = sharedQuotaPoolKey(view);
    const bucketKey = poolKey ? `pool:${poolKey}` : `single:${quotaTargetKey(view.target)}`;
    const list = buckets.get(bucketKey);
    if (list) {
      list.push(view);
    } else {
      buckets.set(bucketKey, [view]);
      order.push(bucketKey);
    }
  }
  return order.map((bucketKey) => {
    const members = buckets.get(bucketKey)!;
    const primary = members.length === 1 ? members[0]! : pickPrimaryView(members);
    return {
      key: members.length === 1 ? quotaTargetKey(primary.target) : bucketKey,
      primary,
      members,
    };
  });
}

/** Member label prefers a more specific source-provided client label (e.g. `Agy CLI`) when aligned with owner name. */
export function quotaMemberLabel(view: QuotaView): string {
  const ownerName = quotaChannelName(view);
  const snapLabel = (
    view.current.kind === 'available' ? view.current.snapshot.label : view.lastSnapshot?.label
  )?.trim();
  if (
    snapLabel &&
    snapLabel.toLowerCase().startsWith(ownerName.toLowerCase() + ' ') &&
    snapLabel.length > ownerName.length
  ) {
    return snapLabel;
  }
  return ownerName;
}

/** Word-level common prefix across shared members (e.g. `Agy` + `Agy App` -> `Agy`). */
export function sharedGroupTitle(group: QuotaCardGroup): string {
  if (group.members.length <= 1) return quotaChannelName(group.primary);
  const wordLists = group.members.map((member) => quotaChannelName(member).split(/\s+/));
  const prefix: string[] = [];
  const minLen = Math.min(...wordLists.map((list) => list.length));
  for (let i = 0; i < minLen; i++) {
    const candidate = wordLists[0]![i]!;
    if (wordLists.every((list) => list[i]!.toLowerCase() === candidate.toLowerCase())) {
      prefix.push(candidate);
    } else {
      break;
    }
  }
  return prefix.length > 0 ? prefix.join(' ') : quotaChannelName(group.primary);
}

/** Localized shared-pool badge listing the collaborating channels. */
export function sharedGroupBadgeLabel(
  group: QuotaCardGroup,
  locale: UsageLocale,
): string | undefined {
  if (group.members.length <= 1) return undefined;
  const names = [...new Set(group.members.map((member) => quotaMemberLabel(member)))].toSorted(
    (a, b) => a.localeCompare(b),
  );
  if (names.length <= 1) return undefined;
  if (locale === 'en') {
    const joined =
      names.length === 2
        ? `${names[0]} & ${names[1]}`
        : `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
    return `Shared by ${joined}`;
  }
  return `${names.join(' + ')} 共用`;
}

/**
 * Project a freshly refreshed view onto the refreshed target (including initial
 * scope establishment where the target key transitions from synthetic to real)
 * and onto same-device sibling views belonging to the exact same verified pool.
 */
export function projectRefreshedQuotaView(
  existing: QuotaView,
  updated: QuotaView,
  refreshedTargetKey?: string,
): QuotaView {
  const existingKey = quotaTargetKey(existing.target);
  if (
    existingKey === quotaTargetKey(updated.target) ||
    (refreshedTargetKey !== undefined && existingKey === refreshedTargetKey)
  ) {
    return updated;
  }
  const existingPool = sharedQuotaPoolKey(existing);
  const updatedPool = sharedQuotaPoolKey(updated);
  if (!existingPool || !updatedPool || existingPool !== updatedPool) return existing;
  // Never downgrade a healthy sibling when another binding fails to refresh.
  if (updated.current.kind !== 'available' && existing.current.kind === 'available') {
    return existing;
  }
  const priorLabel =
    existing.current.kind === 'available'
      ? existing.current.snapshot.label
      : existing.lastSnapshot?.label;
  const current =
    updated.current.kind === 'available'
      ? {
          kind: 'available' as const,
          snapshot: {
            ...updated.current.snapshot,
            target: existing.target,
            ...(priorLabel ? { label: priorLabel } : {}),
          },
        }
      : updated.current;
  const lastSnapshot =
    current.kind === 'available'
      ? current.snapshot
      : updated.lastSnapshot
        ? {
            ...updated.lastSnapshot,
            target: existing.target,
            ...(priorLabel ? { label: priorLabel } : {}),
          }
        : existing.lastSnapshot;
  return {
    ...existing,
    current,
    ...(lastSnapshot && { lastSnapshot }),
    freshness: updated.freshness,
    connectivity: updated.connectivity,
    ...(updated.fetchedAt && { fetchedAt: updated.fetchedAt }),
    ...(updated.nextRefreshAt && { nextRefreshAt: updated.nextRefreshAt }),
  };
}
