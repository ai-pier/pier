import type { QuotaView, QuotaWindow } from './quota.ts';
import { nativeProviderId } from './providers.ts';
import type { ReplyModel } from './replies.ts';
import type {
  RoutingDecision,
  RoutingQuotaBinding,
  RoutingQuotaDeviceSnapshot,
  RoutingQuotaState,
} from './routing-schema.ts';

export interface RoutingQuotaAssessment {
  state: RoutingQuotaState;
  binding: RoutingQuotaBinding;
  ageSeconds?: number;
  remainingTtlSeconds?: number;
  exhausted: boolean;
  weeklyRemainingPercent?: number;
  shortWindowRemainingPercent?: number;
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
    if (model.quotaGroupRef && match.groupId === model.quotaGroupRef) return 'group';
    if (match.modelIds?.some((id) => routingModelMatchesId(model, id))) return 'group';
    return undefined;
  }
  return undefined;
}

export function isQuotaWindowExhausted(window: QuotaWindow): boolean {
  if (window.state === 'exhausted' || window.state === 'disabled') return true;
  if (window.metric.kind === 'percent') return window.metric.remainingPercent <= 0;
  if (window.metric.kind === 'amount' && window.metric.remaining !== undefined) {
    const remaining = Number(window.metric.remaining);
    if (Number.isFinite(remaining) && remaining <= 0) return true;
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
function resolveQuotaViewForChannel(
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
    const binding = quotaWindowMatchesModel(window, model);
    if (binding) matched.push({ window, binding });
  }
  if (matched.length === 0) {
    return { state: 'unverified', binding: 'none', exhausted: false };
  }
  const observedTimes = [
    Date.parse(snapshot.observedAt),
    ...matched.map(({ window }) => Date.parse(window.observedAt)),
  ];
  const oldestObservedMs = Math.min(...observedTimes);
  if (!Number.isFinite(oldestObservedMs)) {
    return { state: 'unverified', binding: 'none', exhausted: false };
  }
  const ageSeconds = Math.max(0, Math.floor((nowMs - oldestObservedMs) / 1000));
  const ttlMs = ttlSeconds * 1000;
  const fresh = view.freshness === 'fresh' && nowMs - oldestObservedMs < ttlMs;
  const binding: RoutingQuotaBinding = matched.some((m) => m.binding === 'model')
    ? 'model'
    : matched.some((m) => m.binding === 'group')
      ? 'group'
      : 'all';
  if (!fresh) {
    return { state: 'stale', binding, ageSeconds, exhausted: false };
  }
  let exhausted = false;
  let weeklyRemainingPercent: number | undefined;
  let shortWindowRemainingPercent: number | undefined;
  for (const { window } of matched) {
    if (isQuotaWindowExhausted(window)) exhausted = true;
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
    ...(snapshot.extraUsage?.enabled !== undefined && {
      extraUsageEnabled: snapshot.extraUsage.enabled,
    }),
  };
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
