import type {
  QuotaMetric,
  QuotaOverviewItem,
  QuotaOwner,
  QuotaView,
  QuotaWindow,
  RuntimeQuotaSnapshot,
} from '@ai-pier/core';
import { isOptionalAddOnQuotaWindow, isQuotaWindowExhausted } from '@ai-pier/core/routing-quota';

export type HudLocale = 'zh' | 'en';

export interface HudQuotaWindow {
  id: string;
  label: string;
  /** Remaining share in `[0, 100]` when the metric can express one. */
  remainingPercent?: number;
  usedPercent?: number;
  /** Human-readable amount such as `12 / 100 credits` for amount metrics. */
  amountLabel?: string;
  unlimited: boolean;
  exhausted: boolean;
  /** Optional add-on balances never mark an account exhausted. */
  optional: boolean;
  state?: QuotaWindow['state'];
  resetsAt?: string;
  /** Milliseconds until reset relative to the snapshot clock (never negative). */
  resetInMs?: number;
  resetLabel?: string;
}

export interface HudQuotaAccount {
  /** Stable identity: device + source binding + opaque quota scope. */
  key: string;
  deviceId: string;
  deviceStatus: QuotaOverviewItem['status'];
  owner: QuotaOwner;
  label: string;
  planLabel?: string;
  availability: 'available' | 'unavailable' | 'failed';
  freshness: QuotaView['freshness'];
  connectivity: QuotaView['connectivity'];
  windows: readonly HudQuotaWindow[];
  /** Lowest remaining percent across primary (non add-on) windows. */
  remainingPercent?: number;
  exhausted: boolean;
  /** Latest reset among exhausted windows: the account is usable again after this instant. */
  cooldownUntil?: string;
  cooldownInMs?: number;
  cooldownLabel?: string;
}

export interface HudQuotaSummary {
  accounts: readonly HudQuotaAccount[];
  exhaustedCount: number;
  minRemainingPercent?: number;
  /** Earliest future reset across all windows (drives countdown cadence). */
  nextResetAt?: string;
  nextResetInMs?: number;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function parseAmount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function metricShares(metric: QuotaMetric): {
  remainingPercent?: number;
  usedPercent?: number;
  amountLabel?: string;
  unlimited: boolean;
} {
  if (metric.kind === 'percent') {
    return {
      remainingPercent: clampPercent(metric.remainingPercent),
      usedPercent: clampPercent(metric.usedPercent),
      unlimited: false,
    };
  }
  if (metric.kind === 'unlimited') return { unlimited: true };
  if (metric.kind !== 'amount') return { unlimited: false };
  const unit = metric.unitLabel ?? metric.currency ?? metric.unit;
  const limit = parseAmount(metric.limit);
  const remaining = parseAmount(metric.remaining);
  const used = parseAmount(metric.used);
  const left = remaining ?? (limit !== undefined && used !== undefined ? limit - used : undefined);
  const amountLabel =
    left !== undefined && limit !== undefined
      ? `${left} / ${limit} ${unit}`
      : left !== undefined
        ? `${left} ${unit}`
        : undefined;
  if (limit === undefined || limit <= 0 || left === undefined) {
    return { unlimited: false, ...(amountLabel && { amountLabel }) };
  }
  const remainingPercent = clampPercent((left / limit) * 100);
  return {
    remainingPercent,
    usedPercent: clampPercent(100 - remainingPercent),
    unlimited: false,
    ...(amountLabel && { amountLabel }),
  };
}

/** Format a reset countdown compactly (`4m 12s`, `2h 05m`, `3d 4h`). */
export function formatHudCountdown(ms: number, locale: HudLocale = 'zh'): string {
  const isEn = locale === 'en';
  if (!Number.isFinite(ms) || ms <= 0) return isEn ? 'resetting' : '即将重置';
  const totalSeconds = Math.ceil(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  if (days > 0) return isEn ? `${days}d ${hours}h` : `${days}天${hours}小时`;
  if (hours > 0) return isEn ? `${hours}h ${pad(minutes)}m` : `${hours}小时${pad(minutes)}分`;
  if (minutes > 0) return isEn ? `${minutes}m ${pad(seconds)}s` : `${minutes}分${pad(seconds)}秒`;
  return isEn ? `${seconds}s` : `${seconds}秒`;
}

function resetIn(resetsAt: string | undefined, now: number): number | undefined {
  if (!resetsAt) return undefined;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - now);
}

/** The snapshot a view currently represents: a failed observation keeps the last known windows. */
export function currentQuotaSnapshot(view: QuotaView): RuntimeQuotaSnapshot | undefined {
  return view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
}

function ownerLabel(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? owner.agent : owner.providerId;
}

function normalizeWindow(window: QuotaWindow, now: number, locale: HudLocale): HudQuotaWindow {
  const shares = metricShares(window.metric);
  const resetInMs = resetIn(window.resetsAt, now);
  return {
    id: window.id,
    label: window.label,
    ...shares,
    exhausted: isQuotaWindowExhausted(window, now),
    optional: isOptionalAddOnQuotaWindow(window),
    ...(window.state !== undefined && { state: window.state }),
    ...(window.resetsAt !== undefined && { resetsAt: window.resetsAt }),
    ...(resetInMs !== undefined && {
      resetInMs,
      resetLabel: formatHudCountdown(resetInMs, locale),
    }),
  };
}

export function normalizeQuotaView(
  item: QuotaOverviewItem,
  view: QuotaView,
  now: number,
  locale: HudLocale,
): HudQuotaAccount {
  const snapshot = currentQuotaSnapshot(view);
  const windows = (snapshot?.windows ?? []).map((window) => normalizeWindow(window, now, locale));
  const primary = windows.filter((window) => !window.optional);
  const percents = primary
    .map((window) => window.remainingPercent)
    .filter((value): value is number => value !== undefined);
  const exhaustedWindows = primary.filter((window) => window.exhausted);
  let cooldownUntil: string | undefined;
  let cooldownMs = -1;
  for (const window of exhaustedWindows) {
    if (window.resetsAt && window.resetInMs !== undefined && window.resetInMs > cooldownMs) {
      cooldownMs = window.resetInMs;
      cooldownUntil = window.resetsAt;
    }
  }
  const target = view.target;
  return {
    key: `${target.deviceId}|${target.sourceBindingId}|${target.quotaScopeId}`,
    deviceId: item.deviceId,
    deviceStatus: item.status,
    owner: target.owner,
    label: snapshot?.label || ownerLabel(target.owner),
    ...(snapshot?.plan?.label && { planLabel: snapshot.plan.label }),
    availability:
      view.current.kind === 'available'
        ? 'available'
        : view.current.kind === 'failed'
          ? 'failed'
          : 'unavailable',
    freshness: view.freshness,
    connectivity: view.connectivity,
    windows,
    ...(percents.length && { remainingPercent: Math.min(...percents) }),
    exhausted: exhaustedWindows.length > 0,
    ...(cooldownUntil && {
      cooldownUntil,
      cooldownInMs: cooldownMs,
      cooldownLabel: formatHudCountdown(cooldownMs, locale),
    }),
  };
}

/** Normalize `GET /api/quota/overview` items into display accounts (empty input stays empty). */
export function summarizeQuotaOverview(
  items: readonly QuotaOverviewItem[],
  now: number,
  locale: HudLocale = 'zh',
): HudQuotaSummary {
  const accounts: HudQuotaAccount[] = [];
  for (const item of items) {
    for (const view of item.views) accounts.push(normalizeQuotaView(item, view, now, locale));
  }
  let exhaustedCount = 0;
  let minRemainingPercent: number | undefined;
  let nextResetInMs: number | undefined;
  let nextResetAt: string | undefined;
  for (const account of accounts) {
    if (account.exhausted) exhaustedCount += 1;
    if (account.remainingPercent !== undefined) {
      minRemainingPercent =
        minRemainingPercent === undefined
          ? account.remainingPercent
          : Math.min(minRemainingPercent, account.remainingPercent);
    }
    for (const window of account.windows) {
      if (window.resetInMs === undefined || window.resetInMs <= 0) continue;
      if (nextResetInMs === undefined || window.resetInMs < nextResetInMs) {
        nextResetInMs = window.resetInMs;
        nextResetAt = window.resetsAt;
      }
    }
  }
  return {
    accounts,
    exhaustedCount,
    ...(minRemainingPercent !== undefined && { minRemainingPercent }),
    ...(nextResetAt !== undefined && { nextResetAt, nextResetInMs }),
  };
}
