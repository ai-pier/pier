import { randomUUID } from 'node:crypto';
import { PierError, type SessionTopologyInfo, type TrustDomain } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  buildActiveExhaustionMap,
  isTrustDomainCompliant,
  resolveChannelTrustDomain,
} from './candidates.ts';
import {
  buildChannelKey,
  normalizeProviderId,
  type StandbyEventKind,
  type StandbyPolicy,
  type StandbyPoolEntry,
  type StandbyScheduler,
} from './model.ts';
import type { StandbyStoreLike } from './store-types.ts';

export const defaultStandbyScheduler: StandbyScheduler = {
  setTimeout(fn, delayMs) {
    const handle = globalThis.setTimeout(fn, delayMs);
    if (handle && typeof handle === 'object' && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    return handle;
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

export interface ObservedRecoveryProof {
  remainingPercent: number;
  observedAtMs: number;
}

export interface StandbyEngineContext {
  readonly store: StandbyStoreLike;
  readonly host: PierPluginServerHost;
  readonly now: () => number;
  readonly scheduler: StandbyScheduler;
  readonly maxEvents: number;
  readonly inFlightLocks: Set<string>;
  readonly observedRecoveryProofs: Map<string, ObservedRecoveryProof>;
  scheduleRecoveryCheck: () => void;
  nowIso(): string;
  recordEvent(input: {
    kind: StandbyEventKind;
    dutyId?: string;
    sessionId?: string;
    matterId?: string;
    originChannelKey?: string;
    targetChannelKey?: string;
    reason?: string;
    detail?: string;
  }): Promise<void>;
  publishChange(
    type:
      | 'standby.duty_changed'
      | 'standby.origin_recovered'
      | 'standby.returned'
      | 'standby.policy_updated',
    payload: Record<string, unknown>,
    sessionId?: string,
    resourceId?: string,
  ): void;
}

export function createStandbyEngineContext(params: {
  store: StandbyStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  scheduler?: StandbyScheduler;
  maxEvents: number;
}): StandbyEngineContext {
  const inFlightLocks = new Set<string>();
  const observedRecoveryProofs = new Map<string, ObservedRecoveryProof>();
  const nowIso = () => new Date(params.now()).toISOString();

  return {
    store: params.store,
    host: params.host,
    now: params.now,
    scheduler: params.scheduler ?? defaultStandbyScheduler,
    maxEvents: params.maxEvents,
    inFlightLocks,
    observedRecoveryProofs,
    scheduleRecoveryCheck: () => {},
    nowIso,
    async recordEvent(input) {
      await params.store.appendEvent(
        {
          id: randomUUID(),
          ...input,
          createdAt: nowIso(),
        },
        params.maxEvents,
      );
    },
    publishChange(type, payload, sessionId, resourceId) {
      params.host.emitPluginEvent({
        type,
        ...(sessionId && { sessionId }),
        ...(resourceId && { resourceId }),
        payload,
      });
      params.host.notifyWorkspaceChange();
    },
  };
}

export function isMatterInScope(policy: StandbyPolicy, matterId?: string): boolean {
  if (!matterId) return false;
  const override = policy.matterOverrides[matterId];
  if (override?.enabled === false) return false;
  if (override?.enabled === true) return true;
  if (policy.scope === 'all_coordinators') return true;
  return policy.selectedMatterIds.includes(matterId);
}

export function effectivePoolForMatter(
  policy: StandbyPolicy,
  matterId?: string,
): StandbyPoolEntry[] {
  if (matterId && policy.matterOverrides[matterId]?.priorityPool?.length) {
    return policy.matterOverrides[matterId]!.priorityPool!;
  }
  return policy.priorityPool;
}

export function resolveSourceTrustDomain(
  host: PierPluginServerHost,
  policy: StandbyPolicy,
  agent: string,
  provider: string,
  matterId?: string,
  persistedTrustDomain?: TrustDomain,
): TrustDomain | undefined {
  const matterDomain = matterId ? policy.matterOverrides[matterId]?.trustDomain : undefined;
  const liveDomain = resolveChannelTrustDomain(
    agent,
    provider,
    host.listProviders(),
    host.listRuntimeSources?.() ?? [],
  );
  if (
    matterDomain === 'internal' ||
    liveDomain === 'internal' ||
    persistedTrustDomain === 'internal'
  ) {
    return 'internal';
  }
  return matterDomain ?? liveDomain ?? persistedTrustDomain;
}

export interface StandbyTrustCheckInput {
  policy: StandbyPolicy;
  action: 'auto_switch' | 'manual_switch' | 'return_to_origin';
  sessionId: string;
  originSessionId?: string;
  dutyId?: string;
  matterId?: string;
  persistedTrustDomain?: TrustDomain;
  sourceAgent: string;
  sourceProvider: string;
  targetAgent: string;
  targetProvider: string;
  targetFallbackTrustDomain?: TrustDomain;
}

export interface StandbyTrustCheckResult {
  allowed: boolean;
  effectiveMatterId?: string;
  sourceTrustDomain?: TrustDomain;
  candidateTrustDomain?: TrustDomain;
}

export interface StandbyTopologySnapshot {
  items?: ReadonlyMap<string, SessionTopologyInfo>;
  failed: boolean;
}

/**
 * Single authoritative topology read helper for Standby.
 * Prefers `host.readSessionTopologyOverview()` so a registered provider that fails
 * (`hasProvider && (!available || degraded)`) is explicitly surfaced as `failed: true`
 * instead of silently collapsing into an empty map.
 */
export async function readTopologySnapshot(
  host: PierPluginServerHost,
): Promise<StandbyTopologySnapshot> {
  if (host.readSessionTopologyOverview) {
    try {
      const overview = await host.readSessionTopologyOverview();
      const failed = Boolean(overview.hasProvider && (!overview.available || overview.degraded));
      if (failed) {
        host.log('warn', 'pier.standby.topology_overview_unavailable', {
          hasProvider: overview.hasProvider,
          available: overview.available,
          providerCount: overview.providerCount,
          ...(overview.degraded && { degraded: true }),
        });
      }
      return { items: overview.items, failed };
    } catch (err) {
      host.log('warn', 'pier.standby.topology_lookup_failed', {
        code: err instanceof PierError ? err.code : 'topology_lookup_failed',
      });
      return { failed: true };
    }
  }
  if (host.readSessionTopology) {
    try {
      return { items: await host.readSessionTopology(), failed: false };
    } catch (err) {
      host.log('warn', 'pier.standby.topology_lookup_failed', {
        code: err instanceof PierError ? err.code : 'topology_lookup_failed',
      });
      return { failed: true };
    }
  }
  return { failed: false };
}

async function resolveAuthoritativeMatterId(
  host: PierPluginServerHost,
  sessionIds: readonly (string | undefined)[],
  knownMatterId?: string,
): Promise<{ matterId?: string; topologyReadFailed: boolean }> {
  if (knownMatterId) return { matterId: knownMatterId, topologyReadFailed: false };
  const ids = sessionIds.filter((id): id is string => Boolean(id));
  if (ids.length === 0) return { topologyReadFailed: false };
  const [topoSnapshot, candidates] = await Promise.all([
    readTopologySnapshot(host),
    host.listSuccessionCandidates
      ? host.listSuccessionCandidates().catch((err) => {
          host.log('debug', 'pier.standby.candidates_lookup_failed', {
            code: err instanceof PierError ? err.code : 'candidates_lookup_failed',
          });
          return [];
        })
      : Promise.resolve([]),
  ]);
  for (const id of ids) {
    const groupId = topoSnapshot.items?.get(id)?.groupId;
    if (groupId) return { matterId: groupId, topologyReadFailed: topoSnapshot.failed };
    const cand = candidates.find((c) => c.sessionId === id);
    if (cand?.groupId) return { matterId: cand.groupId, topologyReadFailed: topoSnapshot.failed };
  }
  return { topologyReadFailed: topoSnapshot.failed };
}

export async function evaluateStandbyTrustDomain(
  ctx: StandbyEngineContext,
  input: StandbyTrustCheckInput,
): Promise<StandbyTrustCheckResult> {
  const { matterId: effectiveMatterId, topologyReadFailed } = await resolveAuthoritativeMatterId(
    ctx.host,
    [input.sessionId, input.originSessionId],
    input.matterId,
  );
  const providers = ctx.host.listProviders();
  const runtimes = ctx.host.listRuntimeSources?.() ?? [];
  const normalizedSourceProvider = normalizeProviderId(input.sourceProvider);
  const normalizedTargetProvider = normalizeProviderId(input.targetProvider);

  const hasInternalMatterOverride = Object.values(input.policy.matterOverrides).some(
    (override) => override.trustDomain === 'internal',
  );
  let sourceTrustDomain = resolveSourceTrustDomain(
    ctx.host,
    input.policy,
    input.sourceAgent,
    normalizedSourceProvider,
    effectiveMatterId,
    input.persistedTrustDomain,
  );
  if (
    topologyReadFailed &&
    !effectiveMatterId &&
    input.policy.strictTrustDomain &&
    hasInternalMatterOverride
  ) {
    sourceTrustDomain = 'internal';
  }
  const candidateTrustDomain = resolveChannelTrustDomain(
    input.targetAgent,
    normalizedTargetProvider,
    providers,
    runtimes,
    input.targetFallbackTrustDomain,
  );
  const allowed = isTrustDomainCompliant({
    sourceTrustDomain,
    candidateTrustDomain,
    strictTrustDomain: input.policy.strictTrustDomain,
  });
  if (!allowed) {
    await ctx.recordEvent({
      kind: 'trust_domain_blocked',
      ...(input.dutyId && { dutyId: input.dutyId }),
      sessionId: input.sessionId,
      ...(effectiveMatterId && { matterId: effectiveMatterId }),
      originChannelKey: buildChannelKey(input.sourceAgent, normalizedSourceProvider),
      targetChannelKey: buildChannelKey(input.targetAgent, normalizedTargetProvider),
      reason: 'strict_trust_domain',
      detail: `${input.action} blocked: source=${sourceTrustDomain ?? 'none'} candidate=${candidateTrustDomain ?? 'undeclared'}`,
    });
  }
  return {
    allowed,
    ...(effectiveMatterId && { effectiveMatterId }),
    ...(sourceTrustDomain && { sourceTrustDomain }),
    ...(candidateTrustDomain && { candidateTrustDomain }),
  };
}

/**
 * Single authoritative trustDomain gate shared by auto_switch, manual_switch, and return_to_origin.
 * Always resolves authoritative matter affiliation, evaluates live provider declarations and current policy,
 * audits `trust_domain_blocked`, and fails closed with HTTP 403.
 */
export async function assertStandbyTrustDomain(
  ctx: StandbyEngineContext,
  input: StandbyTrustCheckInput,
): Promise<StandbyTrustCheckResult> {
  const result = await evaluateStandbyTrustDomain(ctx, input);
  if (!result.allowed) {
    throw new PierError(
      'trust_domain_blocked',
      '当前会话受合规安全域保护，无法切换到非同安全域通道。',
      403,
    );
  }
  return result;
}

export async function pickNextCandidate(
  ctx: StandbyEngineContext,
  params: {
    policy: StandbyPolicy;
    pool: readonly StandbyPoolEntry[];
    currentAgent: string;
    currentProvider: string;
    persistedTrustDomain?: TrustDomain;
    sessionId: string;
    originSessionId?: string;
    matterId?: string;
    dutyId?: string;
    action: 'auto_switch' | 'manual_switch';
    extraCoolingKeys?: ReadonlySet<string>;
  },
): Promise<{ entry: StandbyPoolEntry; sourceTrustDomain?: TrustDomain } | undefined> {
  const { policy, pool, currentAgent, currentProvider, sessionId, matterId } = params;
  const currentChannelKey = buildChannelKey(currentAgent, currentProvider);
  const activeExhaustions = buildActiveExhaustionMap(
    ctx.host.listQuotaExhaustions?.() ?? [],
    ctx.now(),
  );

  let trustBlockedCount = 0;
  let coolingCount = 0;

  for (const entry of pool) {
    const targetKey = buildChannelKey(entry.agent, entry.provider);
    if (targetKey === currentChannelKey) continue;
    const trustCheck = await evaluateStandbyTrustDomain(ctx, {
      policy,
      action: params.action,
      sessionId,
      originSessionId: params.originSessionId,
      dutyId: params.dutyId,
      matterId,
      persistedTrustDomain: params.persistedTrustDomain,
      sourceAgent: currentAgent,
      sourceProvider: currentProvider,
      targetAgent: entry.agent,
      targetProvider: entry.provider,
      targetFallbackTrustDomain: entry.trustDomain,
    });
    if (!trustCheck.allowed) {
      trustBlockedCount += 1;
      continue;
    }
    if (activeExhaustions.has(targetKey) || params.extraCoolingKeys?.has(targetKey)) {
      coolingCount += 1;
      continue;
    }
    return {
      entry,
      ...(trustCheck.sourceTrustDomain && { sourceTrustDomain: trustCheck.sourceTrustDomain }),
    };
  }

  await ctx.recordEvent({
    kind: 'candidate_unavailable',
    ...(params.dutyId && { dutyId: params.dutyId }),
    sessionId,
    ...(matterId && { matterId }),
    originChannelKey: currentChannelKey,
    reason:
      trustBlockedCount > 0 && coolingCount === 0
        ? 'all_candidates_trust_blocked'
        : coolingCount > 0
          ? 'all_candidates_cooling'
          : 'no_pool_candidates',
    detail: `trustBlocked=${trustBlockedCount} cooling=${coolingCount}`,
  });
  return undefined;
}

export async function readSessionConfigSafe(
  host: PierPluginServerHost,
  sessionId: string,
): Promise<Awaited<ReturnType<PierPluginServerHost['readSessionConfiguration']>> | undefined> {
  try {
    return await host.readSessionConfiguration(sessionId);
  } catch (err) {
    host.log('debug', 'pier.standby.read_session_config_failed', {
      sessionId,
      code: err instanceof PierError ? err.code : 'read_config_failed',
    });
    return undefined;
  }
}
