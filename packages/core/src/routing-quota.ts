import type { ChannelQuotaExhaustion, QuotaView, QuotaWindow } from './quota.ts';
import { nativeProviderId } from './providers.ts';
import type { ReplyModel } from './replies.ts';
import type {
  RoutingDecision,
  RoutingQuotaBinding,
  RoutingQuotaDeviceSnapshot,
  RoutingQuotaState,
} from './routing-schema.ts';

export const defaultSoftWeeklyTtlSeconds = 30 * 60;

export interface RoutingQuotaAssessment {
  state: RoutingQuotaState;
  binding: RoutingQuotaBinding;
  ageSeconds?: number;
  remainingTtlSeconds?: number;
  exhausted: boolean;
  weeklyRemainingPercent?: number;
  shortWindowRemainingPercent?: number;
  /**
   * Recent cached weekly remaining percent within the soft weekly cache window
   * and before `resetsAt`. Used only for soft policy reserve avoidance when
   * `state === 'stale'`; never satisfies hard budget constraints or leaks into
   * `RoutingDecision.quota.weeklyRemainingPercent`.
   */
  cachedWeeklyRemainingPercent?: number;
  extraUsageEnabled?: boolean;
}

export type RoutingBudgetEligibility =
  | 'verified_ok'
  | 'verified_below_reserve'
  | 'missing_observation';

export function normalizeRoutingProvider(provider?: string): string {
  const trimmed = provider?.trim();
  return trimmed || nativeProviderId;
}

export function routingModelMatchesId(model: ReplyModel, target: string): boolean {
  const normalized = target.trim();
  if (!normalized) return false;
  return model.id === normalized || Boolean(model.aliases?.includes(normalized));
}

export function classifyQuotaWindowKind(window: QuotaWindow): 'short' | 'weekly' | 'other' {
  if (typeof window.windowSeconds === 'number') {
    if (window.windowSeconds <= 24 * 3600) return 'short';
    if (window.windowSeconds >= 5 * 24 * 3600) return 'weekly';
    return 'other';
  }
  const lower = window.id.toLowerCase();
  if (/(^|[-_:])(5h|short|hourly)($|[-_:])/.test(lower)) return 'short';
  if (/(^|[-_:])(7d|weekly|week)($|[-_:])/.test(lower)) return 'weekly';
  return 'other';
}

export function quotaWindowMatchesModel(
  window: QuotaWindow,
  model: ReplyModel,
): RoutingQuotaBinding | undefined {
  const match = window.modelMatch;
  if (match.kind === 'all') return 'all';
  if (match.kind === 'models') {
    return match.modelIds.some((id) => routingModelMatchesId(model, id)) ? 'model' : undefined;
  }
  if (match.kind === 'group') {
    if (model.quotaGroupRef) {
      return match.groupId === model.quotaGroupRef ? 'group' : undefined;
    }
    if (match.modelIds?.some((id) => routingModelMatchesId(model, id))) return 'group';
    return undefined;
  }
  return undefined;
}

export function isQuotaWindowReset(window: QuotaWindow, nowMs: number): boolean {
  if (!window.resetsAt) return false;
  const resetMs = Date.parse(window.resetsAt);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

/**
 * Optional add-on credit balances (such as unpurchased or overflow credit wallets)
 * are distinct from primary subscription rate-limit / spend-control windows and
 * must never mark a healthy subscription exhausted when their balance is zero.
 */
export function isOptionalAddOnQuotaWindow(window: QuotaWindow): boolean {
  if (window.upstreamActive === false) return true;
  return (
    window.metric.kind === 'amount' &&
    window.metric.unit === 'credits' &&
    window.metric.limit === undefined &&
    /(^|[-_:])credits$/i.test(window.id)
  );
}

export function isQuotaWindowExhausted(window: QuotaWindow, nowMs?: number): boolean {
  if (nowMs !== undefined && isQuotaWindowReset(window, nowMs)) return false;
  if (window.upstreamActive === false) return false;
  if (window.state === 'exhausted' || window.state === 'disabled') return true;
  if (isOptionalAddOnQuotaWindow(window)) return false;
  if (window.metric.kind === 'percent') return window.metric.remainingPercent <= 0;
  if (window.metric.kind === 'amount') {
    if (window.metric.remaining !== undefined) {
      const remaining = Number(window.metric.remaining);
      if (Number.isFinite(remaining) && remaining <= 0) return true;
    }
    if (window.metric.limit !== undefined && window.metric.used !== undefined) {
      const limit = Number(window.metric.limit);
      const used = Number(window.metric.used);
      if (Number.isFinite(limit) && Number.isFinite(used) && used >= limit) return true;
    }
  }
  return false;
}

function quotaViewMatchesOwner(
  view: QuotaView,
  channel: { deviceId: string; agent: string; provider: string },
): boolean {
  if (view.target.deviceId !== channel.deviceId) return false;
  const provider = normalizeRoutingProvider(channel.provider);
  if (provider === nativeProviderId) {
    return view.target.owner.kind === 'runtime' && view.target.owner.agent === channel.agent;
  }
  return view.target.owner.kind === 'provider' && view.target.owner.providerId === provider;
}

/**
 * Resolve the unique quota view for a channel on one device.
 * Matches `(deviceId, sourceBindingId, owner)` when `sourceBindingId` is known;
 * if multiple views share `(deviceId, owner)` without a disambiguating `sourceBindingId`,
 * returns `'ambiguous'` rather than blindly picking the first view.
 */
export function resolveQuotaViewForChannel(
  views: readonly QuotaView[],
  channel: { deviceId: string; sourceBindingId?: string; agent: string; provider: string },
): { kind: 'matched'; view: QuotaView } | { kind: 'none' } | { kind: 'ambiguous' } {
  const ownerMatches = views.filter((item) => quotaViewMatchesOwner(item, channel));
  if (ownerMatches.length === 0) return { kind: 'none' };
  if (channel.sourceBindingId) {
    const exact = ownerMatches.filter(
      (item) => item.target.sourceBindingId === channel.sourceBindingId,
    );
    if (exact.length === 1) return { kind: 'matched', view: exact[0]! };
    if (exact.length > 1) return { kind: 'ambiguous' };
    return { kind: 'none' };
  }
  if (ownerMatches.length === 1) return { kind: 'matched', view: ownerMatches[0]! };
  return { kind: 'ambiguous' };
}

export function assessCandidateQuota(
  channel: { deviceId: string; sourceBindingId?: string; agent: string; provider: string },
  model: ReplyModel,
  quotaDevice: RoutingQuotaDeviceSnapshot | undefined,
  nowMs: number,
  ttlSeconds: number,
  softWeeklyTtlSeconds = defaultSoftWeeklyTtlSeconds,
): RoutingQuotaAssessment {
  if (!quotaDevice || quotaDevice.deviceId !== channel.deviceId) {
    return { state: 'unknown', binding: 'none', exhausted: false };
  }
  if (quotaDevice.status !== 'ready') {
    return { state: quotaDevice.status, binding: 'none', exhausted: false };
  }
  const resolved = resolveQuotaViewForChannel(quotaDevice.views, channel);
  if (resolved.kind === 'none') {
    return { state: 'unknown', binding: 'none', exhausted: false };
  }
  if (resolved.kind === 'ambiguous') {
    return { state: 'ambiguous', binding: 'none', exhausted: false };
  }
  const { view } = resolved;
  if (view.connectivity === 'offline') {
    return { state: 'offline', binding: 'none', exhausted: false };
  }
  if (view.current.kind === 'failed') {
    return { state: 'failed', binding: 'none', exhausted: false };
  }
  if (view.current.kind === 'unavailable') {
    const reason = view.current.reason;
    if (reason === 'unsupported' || reason === 'not-subscription') {
      return { state: 'unsupported', binding: 'none', exhausted: false };
    }
    if (
      reason === 'scope-unverified' ||
      reason === 'schema-unverified' ||
      reason === 'auth-required'
    ) {
      return { state: 'unverified', binding: 'none', exhausted: false };
    }
    return { state: 'unknown', binding: 'none', exhausted: false };
  }
  const snapshot = view.current.snapshot;
  if (!view.target.accountGeneration.trim()) {
    return { state: 'unverified', binding: 'none', exhausted: false };
  }
  const matched: Array<{ window: QuotaWindow; binding: RoutingQuotaBinding }> = [];
  for (const window of snapshot.windows) {
    if (
      isOptionalAddOnQuotaWindow(window) &&
      window.state !== 'exhausted' &&
      window.state !== 'disabled'
    ) {
      continue;
    }
    const binding = quotaWindowMatchesModel(window, model);
    if (binding) matched.push({ window, binding });
  }
  if (matched.length === 0) {
    return { state: 'unverified', binding: 'none', exhausted: false };
  }
  const binding: RoutingQuotaBinding = matched.some((m) => m.binding === 'model')
    ? 'model'
    : matched.some((m) => m.binding === 'group')
      ? 'group'
      : 'all';
  const activeMatched = matched.filter(({ window }) => !isQuotaWindowReset(window, nowMs));
  const timeSource = activeMatched.length > 0 ? activeMatched : matched;
  const observedTimes = [
    Date.parse(snapshot.observedAt),
    ...timeSource.map(({ window }) => Date.parse(window.observedAt)),
  ];
  const oldestObservedMs = Math.min(...observedTimes);
  if (!Number.isFinite(oldestObservedMs)) {
    return { state: 'unverified', binding: 'none', exhausted: false };
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - oldestObservedMs) / 1000));
  if (activeMatched.length === 0) {
    return {
      state: 'stale',
      binding,
      ageSeconds,
      exhausted: false,
      ...(snapshot.extraUsage?.enabled !== undefined && {
        extraUsageEnabled: snapshot.extraUsage.enabled,
      }),
    };
  }
  const ttlMs = ttlSeconds * 1000;
  const fresh =
    view.freshness === 'fresh' && nowMs >= oldestObservedMs && nowMs - oldestObservedMs < ttlMs;
  const effectiveSoftWeeklyTtlMs = Math.max(ttlSeconds, softWeeklyTtlSeconds) * 1000;
  let cachedWeeklyRemainingPercent: number | undefined;
  for (const { window } of activeMatched) {
    if (window.metric.kind !== 'percent' || classifyQuotaWindowKind(window) !== 'weekly') continue;
    const windowObservedMs = Date.parse(window.observedAt);
    if (
      Number.isFinite(windowObservedMs) &&
      nowMs >= windowObservedMs &&
      nowMs - windowObservedMs < effectiveSoftWeeklyTtlMs
    ) {
      cachedWeeklyRemainingPercent =
        cachedWeeklyRemainingPercent === undefined
          ? window.metric.remainingPercent
          : Math.min(cachedWeeklyRemainingPercent, window.metric.remainingPercent);
    }
  }
  if (!fresh) {
    return {
      state: 'stale',
      binding,
      ageSeconds,
      exhausted: false,
      ...(cachedWeeklyRemainingPercent !== undefined && { cachedWeeklyRemainingPercent }),
      ...(snapshot.extraUsage?.enabled !== undefined && {
        extraUsageEnabled: snapshot.extraUsage.enabled,
      }),
    };
  }
  let exhausted = false;
  let weeklyRemainingPercent: number | undefined;
  let shortWindowRemainingPercent: number | undefined;
  for (const { window } of activeMatched) {
    if (isQuotaWindowExhausted(window, nowMs)) exhausted = true;
    if (window.metric.kind === 'percent') {
      const kind = classifyQuotaWindowKind(window);
      if (kind === 'weekly') {
        weeklyRemainingPercent =
          weeklyRemainingPercent === undefined
            ? window.metric.remainingPercent
            : Math.min(weeklyRemainingPercent, window.metric.remainingPercent);
      } else if (kind === 'short') {
        shortWindowRemainingPercent =
          shortWindowRemainingPercent === undefined
            ? window.metric.remainingPercent
            : Math.min(shortWindowRemainingPercent, window.metric.remainingPercent);
      }
    }
  }
  return {
    state: 'fresh',
    binding,
    ageSeconds,
    remainingTtlSeconds: Math.max(1, ttlSeconds - ageSeconds),
    exhausted,
    ...(weeklyRemainingPercent !== undefined && { weeklyRemainingPercent }),
    ...(shortWindowRemainingPercent !== undefined && { shortWindowRemainingPercent }),
    ...(cachedWeeklyRemainingPercent !== undefined && { cachedWeeklyRemainingPercent }),
    ...(snapshot.extraUsage?.enabled !== undefined && {
      extraUsageEnabled: snapshot.extraUsage.enabled,
    }),
  };
}

export function isBelowSoftWeeklyReserve(
  quota: RoutingQuotaAssessment,
  weeklyReserveThreshold: number | undefined,
): boolean {
  if (weeklyReserveThreshold === undefined) return false;
  const effectiveWeekly = quota.weeklyRemainingPercent ?? quota.cachedWeeklyRemainingPercent;
  return effectiveWeekly !== undefined && effectiveWeekly <= weeklyReserveThreshold;
}

/**
 * Classify a candidate against hard/soft budget requirements without conflating
 * missing weekly windows with healthy weekly headroom.
 */
export function classifyBudgetEligibility(
  quota: RoutingQuotaAssessment,
  options: { requireFreshQuota?: boolean; weeklyReservePercent?: number },
): RoutingBudgetEligibility {
  if (quota.state !== 'fresh') return 'missing_observation';
  if (options.weeklyReservePercent !== undefined) {
    if (quota.weeklyRemainingPercent === undefined) return 'missing_observation';
    if (quota.weeklyRemainingPercent <= options.weeklyReservePercent) {
      return 'verified_below_reserve';
    }
  }
  return 'verified_ok';
}

export function formatQuotaSummary(assessment: RoutingQuotaAssessment): RoutingDecision['quota'] {
  return {
    state: assessment.state,
    binding: assessment.binding,
    ...(assessment.ageSeconds !== undefined && { ageSeconds: assessment.ageSeconds }),
    ...(assessment.weeklyRemainingPercent !== undefined && {
      weeklyRemainingPercent: assessment.weeklyRemainingPercent,
    }),
    ...(assessment.shortWindowRemainingPercent !== undefined && {
      shortWindowRemainingPercent: assessment.shortWindowRemainingPercent,
    }),
  };
}

export function computeDecisionValiditySeconds(
  assessment: RoutingQuotaAssessment,
  policyExpiresAt: string | undefined,
  nowMs: number,
  defaultDecisionTtlSeconds: number,
): number {
  let ttl = defaultDecisionTtlSeconds;
  if (assessment.remainingTtlSeconds !== undefined) {
    ttl = Math.min(ttl, assessment.remainingTtlSeconds);
  }
  if (policyExpiresAt) {
    const remaining = Math.floor((Date.parse(policyExpiresAt) - nowMs) / 1000);
    if (Number.isFinite(remaining)) ttl = Math.min(ttl, Math.max(0, remaining));
  }
  return Math.max(0, ttl);
}

export function isChannelExhaustionActive(
  exhaustion: ChannelQuotaExhaustion | undefined,
  nowMs: number,
): boolean {
  if (!exhaustion) return false;
  const expiresMs = Date.parse(exhaustion.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
  if (exhaustion.resetsAt) {
    const resetMs = Date.parse(exhaustion.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
  }
  return true;
}

export function applyObservedExhaustionFilter<
  T extends {
    channel: { agent: string; observedExhaustion?: ChannelQuotaExhaustion };
    provider: string;
    reasons: string[];
  },
>(
  pool: readonly T[],
  explicit: { agent?: string; provider?: string },
  nowMs: number,
): { ok: true; pool: T[] } | { ok: false; code: string; message: string } {
  const healthy = pool.filter(
    (item) => !isChannelExhaustionActive(item.channel.observedExhaustion, nowMs),
  );
  const exhausted = pool.filter((item) =>
    isChannelExhaustionActive(item.channel.observedExhaustion, nowMs),
  );
  if (exhausted.length === 0) return { ok: true, pool: [...pool] };
  if (healthy.length > 0) {
    for (const item of healthy) {
      if (!item.reasons.includes('avoided_exhausted_channel')) {
        if (item.reasons.length < 3) item.reasons.push('avoided_exhausted_channel');
        else item.reasons[item.reasons.length - 1] = 'avoided_exhausted_channel';
      }
    }
    return { ok: true, pool: healthy };
  }
  if (explicit.agent || explicit.provider) {
    for (const item of exhausted) {
      if (!item.reasons.includes('channel_quota_exhausted')) {
        if (item.reasons.length < 3) item.reasons.push('channel_quota_exhausted');
        else item.reasons[item.reasons.length - 1] = 'channel_quota_exhausted';
      }
    }
    return { ok: true, pool: exhausted };
  }
  const sample = exhausted[0]!;
  const resetHint = sample.channel.observedExhaustion?.resetsAt
    ? ` (resets at ${sample.channel.observedExhaustion.resetsAt})`
    : '';
  return {
    ok: false,
    code: 'quota_exhausted',
    message: `Observed quota exhaustion for ${sample.channel.agent}/${sample.provider}${resetHint}`,
  };
}
