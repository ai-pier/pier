import { randomUUID } from 'node:crypto';
import { PierError, type TrustDomain } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  buildActiveExhaustionMap,
  isTrustDomainCompliant,
  resolveChannelTrustDomain,
} from './candidates.ts';
import {
  buildChannelKey,
  type StandbyEventKind,
  type StandbyPolicy,
  type StandbyPoolEntry,
} from './model.ts';
import type { StandbyStoreLike } from './store-types.ts';

export interface StandbyEngineContext {
  readonly store: StandbyStoreLike;
  readonly host: PierPluginServerHost;
  readonly now: () => number;
  readonly maxEvents: number;
  readonly inFlightLocks: Set<string>;
  readonly pendingRecoveryDutyIds: Set<string>;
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
  maxEvents: number;
}): StandbyEngineContext {
  const inFlightLocks = new Set<string>();
  const pendingRecoveryDutyIds = new Set<string>();

  const nowIso = () => new Date(params.now()).toISOString();

  return {
    store: params.store,
    host: params.host,
    now: params.now,
    maxEvents: params.maxEvents,
    inFlightLocks,
    pendingRecoveryDutyIds,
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
): TrustDomain | undefined {
  const matterDomain = matterId ? policy.matterOverrides[matterId]?.trustDomain : undefined;
  if (matterDomain === 'internal') return 'internal';
  const liveDomain = resolveChannelTrustDomain(
    agent,
    provider,
    host.listProviders(),
    host.listRuntimeSources?.() ?? [],
  );
  return liveDomain ?? matterDomain;
}

export async function pickNextCandidate(
  ctx: StandbyEngineContext,
  params: {
    policy: StandbyPolicy;
    pool: readonly StandbyPoolEntry[];
    currentChannelKey: string;
    sourceTrustDomain?: TrustDomain;
    sessionId: string;
    matterId?: string;
    extraCoolingKeys?: ReadonlySet<string>;
  },
): Promise<StandbyPoolEntry | undefined> {
  const { policy, pool, currentChannelKey, sourceTrustDomain, sessionId, matterId } = params;
  const providers = ctx.host.listProviders();
  const runtimes = ctx.host.listRuntimeSources?.() ?? [];
  const activeExhaustions = buildActiveExhaustionMap(
    ctx.host.listQuotaExhaustions?.() ?? [],
    ctx.now(),
  );

  let trustBlockedCount = 0;
  let coolingCount = 0;

  for (const entry of pool) {
    const targetKey = buildChannelKey(entry.agent, entry.provider);
    if (targetKey === currentChannelKey) continue;
    const candidateTrust = resolveChannelTrustDomain(
      entry.agent,
      entry.provider,
      providers,
      runtimes,
      entry.trustDomain,
    );
    if (
      !isTrustDomainCompliant({
        sourceTrustDomain,
        candidateTrustDomain: candidateTrust,
        strictTrustDomain: policy.strictTrustDomain,
      })
    ) {
      trustBlockedCount += 1;
      await ctx.recordEvent({
        kind: 'trust_domain_blocked',
        sessionId,
        ...(matterId && { matterId }),
        originChannelKey: currentChannelKey,
        targetChannelKey: targetKey,
        reason: 'strict_trust_domain',
        detail: `source=${sourceTrustDomain ?? 'none'} candidate=${candidateTrust ?? 'undeclared'}`,
      });
      continue;
    }
    if (activeExhaustions.has(targetKey) || params.extraCoolingKeys?.has(targetKey)) {
      coolingCount += 1;
      continue;
    }
    return entry;
  }

  await ctx.recordEvent({
    kind: 'candidate_unavailable',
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
