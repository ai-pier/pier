import type {
  QuotaMetric,
  QuotaOverviewItem,
  QuotaOwner,
  QuotaView,
  QuotaWindow,
  RuntimeQuotaSnapshot,
} from '@ai-pier/core';
import {
  isOptionalAddOnQuotaWindow,
  isQuotaWindowExhausted,
  normalizeRoutingProvider,
} from '@ai-pier/core/routing-quota';
import type { HudSessionEntry } from './hud-classify.ts';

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
  /** All distinct owners represented by this account (includes merged views sharing the same quota scope). */
  owners?: readonly QuotaOwner[];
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
  /** Number of unsupported empty quota views filtered out of `accounts`. */
  unsupportedCount?: number;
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

function isResettingNow(ms: number | undefined, label: string | undefined): boolean {
  if (ms !== undefined && (!Number.isFinite(ms) || ms <= 0)) return true;
  if (!label) return false;
  const trimmed = label.trim();
  return trimmed === '即将重置' || trimmed.toLowerCase() === 'resetting';
}

/**
 * Format a window reset phrase without duplicating the resetting wording
 * (returns `'即将重置'` / `'resetting'` when `resetInMs <= 0`, otherwise
 * `'5分00秒后重置'` / `'resets 5m 00s'`).
 */
export function formatHudResetText(
  input: Pick<HudQuotaWindow, 'resetInMs' | 'resetLabel'>,
  locale: HudLocale = 'zh',
): string | undefined {
  const raw = input.resetLabel?.trim() ?? '';
  if (!raw && input.resetInMs === undefined) return undefined;
  const isEn = locale === 'en';
  if (isResettingNow(input.resetInMs, raw)) {
    return isEn ? 'resetting' : '即将重置';
  }
  const countdown =
    raw || (input.resetInMs !== undefined ? formatHudCountdown(input.resetInMs, locale) : '');
  if (!countdown) return undefined;
  return isEn ? `resets ${countdown}` : `${countdown}后重置`;
}

/**
 * Format an exhausted account cooldown badge without duplicating the resetting wording
 * (returns `'即将重置'` / `'Resetting'` when `cooldownInMs <= 0`, `'冷却 …'` / `'Reset …'`
 * while counting down, or `'已耗尽'` / `'Exhausted'` when no reset instant is known).
 */
export function formatHudCooldownText(
  account: Pick<HudQuotaAccount, 'cooldownInMs' | 'cooldownLabel'>,
  locale: HudLocale = 'zh',
): string {
  const isEn = locale === 'en';
  const raw = account.cooldownLabel?.trim() ?? '';
  if (!raw && account.cooldownInMs === undefined) {
    return isEn ? 'Exhausted' : '已耗尽';
  }
  if (isResettingNow(account.cooldownInMs, raw)) {
    return isEn ? 'Resetting' : '即将重置';
  }
  const countdown =
    raw ||
    (account.cooldownInMs !== undefined ? formatHudCountdown(account.cooldownInMs, locale) : '');
  if (!countdown) return isEn ? 'Exhausted' : '已耗尽';
  return isEn ? `Reset ${countdown}` : `冷却 ${countdown}`;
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

/**
 * True when a view declares active quota queries unsupported (via `capabilities.active`
 * or `current.reason === 'unsupported'`) and carries neither window data nor an error
 * signal. Such empty views are filtered out of display lists.
 */
export function isHiddenUnsupportedQuotaView(view: QuotaView): boolean {
  if (view.current.kind === 'failed') return false;
  const snapshot = currentQuotaSnapshot(view);
  if ((snapshot?.windows.length ?? 0) > 0) return false;
  return (
    view.capabilities?.active === 'unsupported' ||
    (view.current.kind === 'unavailable' && view.current.reason === 'unsupported')
  );
}

function ownerLabel(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? owner.agent : owner.providerId;
}

function ownerIdentityKey(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? `runtime:${owner.agent}` : `provider:${owner.providerId}`;
}

function ownerMatchesSession(
  owner: QuotaOwner,
  sessionAgent: string,
  sessionProvider: string,
  nativeProvider: string,
): boolean {
  if (owner.kind === 'runtime') {
    return sessionProvider === nativeProvider && sessionAgent === owner.agent;
  }
  return sessionProvider === owner.providerId;
}

/**
 * Match cooldown-affected HUD sessions owned by a quota account, including all merged
 * `owners` when multiple runtimes on the same device share one verified quota pool.
 * Local sessions (without `session.device`) only match when `localDeviceId` is known
 * and equals `account.deviceId`, matching `resolveSessionCooldown` device isolation.
 */
export function matchAffectedSessions(
  account: Pick<HudQuotaAccount, 'deviceId' | 'owner' | 'owners'>,
  sessions: readonly HudSessionEntry[] | undefined,
  localDeviceId?: string,
): HudSessionEntry[] {
  if (!sessions?.length) return [];
  const nativeProvider = normalizeRoutingProvider(undefined);
  return sessions.filter((entry) => {
    if (entry.status !== 'cooldown' && !entry.cooldown) return false;
    const deviceId = entry.session.device?.id ?? localDeviceId;
    if (!deviceId || deviceId !== account.deviceId) return false;
    const provider = normalizeRoutingProvider(entry.session.provider);
    if (ownerMatchesSession(account.owner, entry.session.agent, provider, nativeProvider)) {
      return true;
    }
    return Boolean(
      account.owners?.some((owner) =>
        ownerMatchesSession(owner, entry.session.agent, provider, nativeProvider),
      ),
    );
  });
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
    owners: [target.owner],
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

interface QuotaAccountCandidate {
  account: HudQuotaAccount;
  completeness: RuntimeQuotaSnapshot['completeness'] | undefined;
  observedMs: number;
  fetchedMs: number;
}

interface QuotaMergeBucket {
  best: QuotaAccountCandidate;
  owners: QuotaOwner[];
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function availabilityRank(availability: HudQuotaAccount['availability']): number {
  if (availability === 'available') return 2;
  if (availability === 'failed') return 1;
  return 0;
}

function completenessRank(completeness: RuntimeQuotaSnapshot['completeness'] | undefined): number {
  if (completeness === 'complete') return 2;
  if (completeness === 'partial') return 1;
  return 0;
}

function compareQuotaCandidate(a: QuotaAccountCandidate, b: QuotaAccountCandidate): number {
  const byHasWindows = Number(a.account.windows.length > 0) - Number(b.account.windows.length > 0);
  if (byHasWindows !== 0) return byHasWindows;
  const byAvailability =
    availabilityRank(a.account.availability) - availabilityRank(b.account.availability);
  if (byAvailability !== 0) return byAvailability;
  const byCompleteness = completenessRank(a.completeness) - completenessRank(b.completeness);
  if (byCompleteness !== 0) return byCompleteness;
  const byWindowCount = a.account.windows.length - b.account.windows.length;
  if (byWindowCount !== 0) return byWindowCount;
  const byFreshness =
    Number(a.account.freshness === 'fresh') - Number(b.account.freshness === 'fresh');
  if (byFreshness !== 0) return byFreshness;
  const byConnectivity =
    Number(a.account.connectivity === 'online') - Number(b.account.connectivity === 'online');
  if (byConnectivity !== 0) return byConnectivity;
  const byObserved = a.observedMs - b.observedMs;
  if (byObserved !== 0) return byObserved;
  return a.fetchedMs - b.fetchedMs;
}

const PLACEHOLDER_QUOTA_SCOPE_IDS = new Set([
  'default',
  'native',
  'local',
  'unknown',
  'unverified',
  'none',
]);

function quotaMergeKey(deviceId: string, view: QuotaView): string | undefined {
  if (view.current.kind === 'unavailable' && view.current.reason === 'scope-unverified') {
    return undefined;
  }
  const scopeId = view.target.quotaScopeId.trim();
  if (!scopeId || PLACEHOLDER_QUOTA_SCOPE_IDS.has(scopeId.toLowerCase())) return undefined;
  const generation = view.target.accountGeneration?.trim() ?? '';
  if (!generation) return undefined;
  const owner = view.target.owner;
  if (owner.kind === 'runtime') {
    return JSON.stringify(['runtime-pool', deviceId, scopeId, generation]);
  }
  return JSON.stringify(['provider-pool', deviceId, owner.providerId, scopeId, generation]);
}

function mergeDistinctOwners(
  primary: QuotaOwner,
  owners: readonly QuotaOwner[],
): readonly QuotaOwner[] {
  const merged: QuotaOwner[] = [primary];
  const seen = new Set<string>([ownerIdentityKey(primary)]);
  for (const owner of owners) {
    const key = ownerIdentityKey(owner);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(owner);
  }
  return merged;
}

/**
 * Normalize `GET /api/quota/overview` items into display accounts (empty input stays empty).
 * Filters out unsupported empty views (reporting their count via `unsupportedCount`) and
 * merges same-device runtime views sharing a non-empty `quotaScopeId` while preserving all
 * merged `owners` for downstream session matching.
 */
export function summarizeQuotaOverview(
  items: readonly QuotaOverviewItem[],
  now: number,
  locale: HudLocale = 'zh',
): HudQuotaSummary {
  let unsupportedCount = 0;
  const buckets: QuotaMergeBucket[] = [];
  const bucketByMergeKey = new Map<string, QuotaMergeBucket>();

  for (const item of items) {
    for (const view of item.views) {
      if (isHiddenUnsupportedQuotaView(view)) {
        unsupportedCount += 1;
        continue;
      }
      const snapshot = currentQuotaSnapshot(view);
      const candidate: QuotaAccountCandidate = {
        account: normalizeQuotaView(item, view, now, locale),
        completeness: snapshot?.completeness,
        observedMs: parseTimestampMs(snapshot?.observedAt),
        fetchedMs: parseTimestampMs(view.fetchedAt),
      };
      const mergeKey = quotaMergeKey(item.deviceId, view);
      if (mergeKey) {
        const existing = bucketByMergeKey.get(mergeKey);
        if (existing) {
          existing.owners.push(view.target.owner);
          if (compareQuotaCandidate(candidate, existing.best) > 0) {
            existing.best = candidate;
          }
          continue;
        }
        const bucket: QuotaMergeBucket = { best: candidate, owners: [view.target.owner] };
        bucketByMergeKey.set(mergeKey, bucket);
        buckets.push(bucket);
      } else {
        buckets.push({ best: candidate, owners: [view.target.owner] });
      }
    }
  }

  const accounts: HudQuotaAccount[] = buckets.map((bucket) => ({
    ...bucket.best.account,
    owners: mergeDistinctOwners(bucket.best.account.owner, bucket.owners),
  }));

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
    unsupportedCount,
    ...(minRemainingPercent !== undefined && { minRemainingPercent }),
    ...(nextResetAt !== undefined && { nextResetAt, nextResetInMs }),
  };
}
