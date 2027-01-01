import {
  nativeProviderId,
  providerAllowsAgent,
  type ChannelQuotaExhaustion,
  type ProviderProfile,
  type QuotaMetric,
  type QuotaOverviewItem,
  type RuntimeSource,
  type TrustDomain,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  buildChannelKey,
  normalizeProviderId,
  type StandbyCandidate,
  type StandbyPolicy,
  type StandbyPoolEntry,
} from './model.ts';

function titleCaseAgent(agent: string): string {
  if (!agent) return agent;
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}

export function deriveShortLabel(label: string, model?: string): string {
  const candidate = model?.trim() || label.trim();
  if (candidate.length <= 20) return candidate;
  const parts = candidate
    .split(/[·/]/)
    .map((p) => p.trim())
    .filter(Boolean);
  const tail = parts.at(-1) ?? candidate;
  return tail.length <= 20 ? tail : `${tail.slice(0, 19)}…`;
}

export function resolveChannelTrustDomain(
  agent: string,
  provider: string,
  providers: readonly ProviderProfile[],
  runtimes: readonly RuntimeSource[],
  fallback?: TrustDomain,
): TrustDomain | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  if (normalizedProvider !== nativeProviderId) {
    const matchedProvider = providers.find((p) => p.id === normalizedProvider);
    if (matchedProvider) return matchedProvider.trustDomain;
    return fallback;
  }
  const matchedRuntime = runtimes.find((r) => r.id === agent);
  if (matchedRuntime?.trustDomain) return matchedRuntime.trustDomain;
  return fallback;
}

/**
 * Fail-closed trust domain boundary check.
 * When `strictTrustDomain` is enabled and the source requires `'internal'`,
 * only candidates explicitly declaring `'internal'` are permitted.
 */
export function isTrustDomainCompliant(params: {
  sourceTrustDomain?: TrustDomain;
  candidateTrustDomain?: TrustDomain;
  strictTrustDomain: boolean;
}): boolean {
  if (!params.strictTrustDomain) return true;
  if (params.sourceTrustDomain === 'internal') {
    return params.candidateTrustDomain === 'internal';
  }
  return true;
}

export function buildActiveExhaustionMap(
  exhaustions: readonly ChannelQuotaExhaustion[],
  nowMs: number,
): Map<string, ChannelQuotaExhaustion> {
  const map = new Map<string, ChannelQuotaExhaustion>();
  for (const item of exhaustions) {
    const expMs = Date.parse(item.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    map.set(buildChannelKey(item.agent, item.providerId), item);
  }
  return map;
}

export function resolveChannelLabel(
  agent: string,
  provider: string,
  providers: readonly ProviderProfile[],
  runtimes: readonly RuntimeSource[],
  pool: readonly StandbyPoolEntry[] = [],
  model?: string,
): string {
  const normalizedProvider = normalizeProviderId(provider);
  const key = buildChannelKey(agent, normalizedProvider);
  const fromPool = pool.find(
    (entry) =>
      buildChannelKey(entry.agent, entry.provider) === key &&
      (!model || !entry.model || entry.model === model),
  );
  if (fromPool) return fromPool.label;
  const rt = runtimes.find((r) => r.id === agent);
  const agentLabel = rt?.label || titleCaseAgent(agent);
  if (normalizedProvider === nativeProviderId) {
    return model ? `${agentLabel} · ${model}` : agentLabel;
  }
  const prov = providers.find((p) => p.id === normalizedProvider);
  const providerLabel = prov?.label || normalizedProvider;
  return model ? `${providerLabel} · ${model}` : `${providerLabel} (${agentLabel})`;
}

export function discoverStandbyCandidates(
  host: PierPluginServerHost,
  policy: StandbyPolicy,
  nowMs: number,
): StandbyCandidate[] {
  const runtimes = host.listRuntimeSources?.() ?? [];
  const providers = host.listProviders();
  const activeExhaustions = buildActiveExhaustionMap(host.listQuotaExhaustions?.() ?? [], nowMs);

  const poolIndexByKey = new Map<string, { index: number; entry: StandbyPoolEntry }>();
  policy.priorityPool.forEach((entry, index) => {
    const key = buildChannelKey(entry.agent, entry.provider);
    if (!poolIndexByKey.has(key)) {
      poolIndexByKey.set(key, { index, entry });
    }
  });

  const candidates = new Map<string, StandbyCandidate>();

  const upsertCandidate = (input: {
    id: string;
    label: string;
    agent: string;
    agentLabel: string;
    provider: string;
    providerLabel: string;
    mode: 'native' | 'proxy';
    model?: string;
    effort?: string;
    trustDomain?: TrustDomain;
  }) => {
    const key = buildChannelKey(input.agent, input.provider);
    const ex = activeExhaustions.get(key);
    const poolInfo = poolIndexByKey.get(key);
    const label = poolInfo?.entry.label || input.label;
    const model = poolInfo?.entry.model ?? input.model;
    const effort = poolInfo?.entry.effort ?? input.effort;
    const effectiveTrust = resolveChannelTrustDomain(
      input.agent,
      input.provider,
      providers,
      runtimes,
      input.trustDomain ?? poolInfo?.entry.trustDomain,
    );
    candidates.set(input.id, {
      id: input.id,
      label,
      shortLabel: deriveShortLabel(label, model),
      agent: input.agent,
      agentLabel: input.agentLabel,
      provider: input.provider,
      providerLabel: input.providerLabel,
      ...(model && { model }),
      ...(effort && { effort }),
      ...(effectiveTrust && { trustDomain: effectiveTrust }),
      mode: input.mode,
      status: ex ? 'cooling' : 'available',
      ...(ex && {
        exhaustedUntil: ex.expiresAt,
        ...(ex.resetsAt && { resetsAt: ex.resetsAt }),
        exhaustionReason: ex.code || ex.detail || 'quota_exhausted',
      }),
      inPool: Boolean(poolInfo),
      ...(poolInfo !== undefined && { poolIndex: poolInfo.index }),
    });
  };

  for (const rt of runtimes) {
    if (rt.canCreate === false) continue;
    const agentLabel = rt.label || titleCaseAgent(rt.id);
    const nativeId = buildChannelKey(rt.id, nativeProviderId);
    upsertCandidate({
      id: nativeId,
      label: agentLabel,
      agent: rt.id,
      agentLabel,
      provider: nativeProviderId,
      providerLabel: agentLabel,
      mode: 'native',
      trustDomain: rt.trustDomain,
    });

    for (const provider of providers) {
      if (provider.mode !== 'proxy') continue;
      if (!providerAllowsAgent(provider, rt.id)) continue;
      if (
        rt.supportedWireApis &&
        rt.supportedWireApis.length > 0 &&
        provider.wireApi &&
        !rt.supportedWireApis.includes(provider.wireApi)
      ) {
        continue;
      }
      const proxyId = buildChannelKey(rt.id, provider.id);
      upsertCandidate({
        id: proxyId,
        label: provider.defaultModel
          ? `${provider.label} · ${provider.defaultModel}`
          : `${provider.label} (${agentLabel})`,
        agent: rt.id,
        agentLabel,
        provider: provider.id,
        providerLabel: provider.label,
        mode: 'proxy',
        ...(provider.defaultModel && { model: provider.defaultModel }),
        ...(provider.trustDomain && { trustDomain: provider.trustDomain }),
      });
    }
  }

  for (const [index, entry] of policy.priorityPool.entries()) {
    const channelId = buildChannelKey(entry.agent, entry.provider);
    if (candidates.has(entry.id) || candidates.has(channelId)) continue;
    const rt = runtimes.find((r) => r.id === entry.agent);
    const prov = providers.find((p) => p.id === entry.provider);
    const ex = activeExhaustions.get(channelId);
    const effectiveTrust = resolveChannelTrustDomain(
      entry.agent,
      entry.provider,
      providers,
      runtimes,
      entry.trustDomain,
    );
    const agentLabel = rt?.label || titleCaseAgent(entry.agent);
    const providerLabel =
      entry.provider === nativeProviderId ? agentLabel : prov?.label || entry.provider;
    candidates.set(entry.id, {
      id: entry.id,
      label: entry.label,
      shortLabel: deriveShortLabel(entry.label, entry.model),
      agent: entry.agent,
      agentLabel,
      provider: entry.provider,
      providerLabel,
      ...(entry.model && { model: entry.model }),
      ...(entry.effort && { effort: entry.effort }),
      ...(effectiveTrust && { trustDomain: effectiveTrust }),
      mode: entry.provider === nativeProviderId ? 'native' : 'proxy',
      status: ex ? 'cooling' : 'available',
      ...(ex && {
        exhaustedUntil: ex.expiresAt,
        ...(ex.resetsAt && { resetsAt: ex.resetsAt }),
        exhaustionReason: ex.code || ex.detail || 'quota_exhausted',
      }),
      inPool: true,
      poolIndex: index,
    });
  }

  return [...candidates.values()].sort((a, b) => {
    if (a.inPool !== b.inPool) return a.inPool ? -1 : 1;
    if (a.poolIndex !== undefined && b.poolIndex !== undefined && a.poolIndex !== b.poolIndex) {
      return a.poolIndex - b.poolIndex;
    }
    return a.label.localeCompare(b.label);
  });
}

function windowRemainingPercent(metric: QuotaMetric): number | undefined {
  if (metric.kind === 'percent')
    return Number.isFinite(metric.remainingPercent) ? metric.remainingPercent : undefined;
  if (metric.kind !== 'amount') return undefined;
  const { limit, remaining, used } = metric;
  const value = remaining === undefined ? used : remaining;
  // Quota amounts are bounded decimal strings. Align their units before subtraction so
  // e.g. 0.35 spent down to 0.07 hits the exact 20% threshold without floating point drift.
  const valid = (s: string | undefined): s is string =>
    typeof s === 'string' && s.length <= 128 && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s);
  if (!valid(limit) || !valid(value)) return undefined;
  const [wholeLimit, fractionLimit = ''] = limit.split('.');
  const [wholeValue, fractionValue = ''] = value.split('.');
  const scale = Math.max(fractionLimit.length, fractionValue.length);
  const total = BigInt(wholeLimit + fractionLimit.padEnd(scale, '0'));
  if (total <= 0n) return undefined;
  const amount = BigInt(wholeValue + fractionValue.padEnd(scale, '0'));
  const balance = remaining === undefined ? total - amount : amount;
  if (balance <= 0n) return 0;
  if (balance >= total) return 100;
  // Recovery thresholds are whole percentages. Truncate fractional digits before
  // converting to Number so a value just below the threshold cannot round up to it.
  const precision = 1_000_000_000_000n;
  return Number((balance * 100n * precision) / total) / Number(precision);
}

export function extractRemainingPercent(
  items: readonly QuotaOverviewItem[],
  agent: string,
  provider: string,
): number | undefined {
  const normalizedProvider = normalizeProviderId(provider);
  let lowest: number | undefined;
  for (const item of items) {
    for (const view of item.views) {
      const owner = view.target.owner;
      const matches =
        normalizedProvider === nativeProviderId
          ? owner.kind === 'runtime' && owner.agent === agent
          : owner.kind === 'provider' && owner.providerId === normalizedProvider;
      if (!matches) continue;
      const snapshot =
        view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
      if (!snapshot) continue;
      for (const win of snapshot.windows) {
        const pct = windowRemainingPercent(win.metric);
        if (pct !== undefined) lowest = lowest === undefined ? pct : Math.min(lowest, pct);
      }
    }
  }
  return lowest;
}
