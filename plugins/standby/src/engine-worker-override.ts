import { nativeProviderId, PierError, type TrustDomain } from '@ai-pier/core';
import type {
  DispatchProfileOverrideContext,
  DispatchProfileOverrideResult,
} from '@ai-pier/core/plugin';
import { resolveChannelTrustDomain } from './candidates.ts';
import { assertStandbyTrustDomain, type StandbyEngineContext } from './engine-context.ts';
import { normalizeProviderId, type StandbyRecipeSlot } from './model.ts';
import { isSlotActivelyExhausted, sameRecipeSlot, WORKER_OVERRIDE_ROLES } from './recipe-links.ts';

/**
 * Resolves a worker dispatch profile override from an active StandbyWorkerDuty.
 *
 * Fail-closed invariants (P0-3):
 * 1. Recipe identity must still match the currently linked standby recipe and `overrideCtx.recipeId`.
 * 2. If `overrideCtx.currentProfile` explicitly configures a different agent, provider, or model
 *    (e.g., per-role customization to an internal provider), abstain (`undefined`) instead of overwriting.
 * 3. Trust-domain enforcement intersects all applicable sources (actual `currentProfile`,
 *    `workerDuty` origin channel, persisted `workerDuty.trustDomain`, linked recipe primary worker
 *    trustDomain, and `overrideCtx.matterId` matter override) and fails closed on any `internal` match.
 */
export async function resolveWorkerDispatchOverride(
  ctx: StandbyEngineContext,
  overrideCtx: DispatchProfileOverrideContext,
): Promise<DispatchProfileOverrideResult | undefined> {
  if (!WORKER_OVERRIDE_ROLES.has(overrideCtx.role)) return undefined;
  const workerDuty = await ctx.store.getWorkerStandby();
  if (!workerDuty) return undefined;

  const policy = await ctx.store.getPolicy();
  const linked = policy.linkedRecipe;
  if (!linked) return undefined;

  // 1. Verify recipe binding & identity: stale worker duties must never override a different recipe.
  if (
    workerDuty.primaryRecipeId &&
    linked.primaryRecipeId &&
    workerDuty.primaryRecipeId !== linked.primaryRecipeId
  ) {
    return undefined;
  }
  if (workerDuty.standbyRecipeId && linked.standbyRecipeId !== workerDuty.standbyRecipeId) {
    return undefined;
  }
  const dutyOriginSlot: StandbyRecipeSlot = {
    agent: workerDuty.originAgent,
    provider: workerDuty.originProvider,
    ...(workerDuty.originModel && { model: workerDuty.originModel }),
    ...(workerDuty.originEffort && { effort: workerDuty.originEffort }),
  };
  if (
    linked.primaryWorker &&
    (!sameRecipeSlot(linked.primaryWorker, dutyOriginSlot) ||
      (workerDuty.originEffort?.trim() ?? '') !== (linked.primaryWorker.effort?.trim() ?? ''))
  ) {
    return undefined;
  }

  // Strict standby slot identity check (P0-3): if the linked recipe's standbyWorker was removed
  // or mutated to a different agent/provider/model/effort, stop overriding immediately so the old
  // worker duty can never borrow the new slot's trustDomain declaration.
  const dutyStandbySlot: StandbyRecipeSlot = {
    agent: workerDuty.standbyAgent,
    provider: workerDuty.standbyProvider,
    ...(workerDuty.standbyModel && { model: workerDuty.standbyModel }),
    ...(workerDuty.standbyEffort && { effort: workerDuty.standbyEffort }),
  };
  if (
    !linked.standbyWorker ||
    !sameRecipeSlot(linked.standbyWorker, dutyStandbySlot) ||
    (workerDuty.standbyEffort?.trim() ?? '') !== (linked.standbyWorker.effort?.trim() ?? '')
  ) {
    return undefined;
  }

  const requestedRecipeId = overrideCtx.recipeId?.trim();
  const expectedRecipeId = workerDuty.primaryRecipeId ?? linked.primaryRecipeId;
  if (requestedRecipeId && (!expectedRecipeId || requestedRecipeId !== expectedRecipeId)) {
    return undefined;
  }

  // 2. Verify actual per-role dispatch profile: never overwrite a role customized to another channel/model.
  const currentProfile = overrideCtx.currentProfile;
  const currentAgent = currentProfile?.agent?.trim();
  const currentProviderRaw = currentProfile?.provider?.trim();
  const currentModel = currentProfile?.model?.trim();
  const dutyOriginAgent = workerDuty.originAgent.trim();
  const dutyOriginProvider = normalizeProviderId(workerDuty.originProvider);
  const dutyOriginModel = workerDuty.originModel?.trim();

  if (currentAgent && currentAgent !== dutyOriginAgent) {
    return undefined;
  }
  if (currentProviderRaw && normalizeProviderId(currentProviderRaw) !== dutyOriginProvider) {
    return undefined;
  }
  if (currentAgent && !currentProviderRaw && dutyOriginProvider !== nativeProviderId) {
    return undefined;
  }
  if (dutyOriginModel && currentModel && currentModel !== dutyOriginModel) {
    return undefined;
  }

  // Conservative target fallback trust domain (P0-3): for targets, 'external'/undefined is stricter
  // than 'internal'. Only permit 'internal' fallback when BOTH the activation-persisted value and
  // the matching current slot agree on 'internal'.
  const persistedStandbyTrust = workerDuty.standbyTrustDomain;
  const currentStandbyTrust = linked.standbyWorker.trustDomain;
  const targetFallbackTrustDomain: TrustDomain | undefined =
    persistedStandbyTrust === 'external' || currentStandbyTrust === 'external'
      ? 'external'
      : persistedStandbyTrust === 'internal' && currentStandbyTrust === 'internal'
        ? 'internal'
        : undefined;

  const targetSlot: StandbyRecipeSlot = {
    agent: workerDuty.standbyAgent,
    provider: workerDuty.standbyProvider,
    ...(workerDuty.standbyModel && { model: workerDuty.standbyModel }),
    ...(workerDuty.standbyEffort && { effort: workerDuty.standbyEffort }),
    ...(targetFallbackTrustDomain && { trustDomain: targetFallbackTrustDomain }),
  };

  // 3. Fail-closed trust domain intersection across currentProfile, workerDuty origin,
  //    persisted duty trustDomain, linked primaryWorker trustDomain, and matter override.
  const providers = ctx.host.listProviders();
  const runtimes = ctx.host.listRuntimeSources?.() ?? [];
  const effectiveSourceAgent = currentAgent ?? dutyOriginAgent;
  const effectiveSourceProvider = currentProviderRaw
    ? normalizeProviderId(currentProviderRaw)
    : currentAgent
      ? nativeProviderId
      : dutyOriginProvider;
  const currentProfileTrustDomain =
    currentAgent || currentProviderRaw
      ? resolveChannelTrustDomain(
          effectiveSourceAgent,
          effectiveSourceProvider,
          providers,
          runtimes,
        )
      : undefined;
  const dutyOriginTrustDomain = resolveChannelTrustDomain(
    dutyOriginAgent,
    dutyOriginProvider,
    providers,
    runtimes,
  );
  const allSourceDomains: Array<TrustDomain | undefined> = [
    currentProfileTrustDomain,
    dutyOriginTrustDomain,
    workerDuty.trustDomain,
    linked.primaryWorker?.trustDomain,
  ];
  const strictestSourceDomain: TrustDomain | undefined = allSourceDomains.includes('internal')
    ? 'internal'
    : allSourceDomains.find((d): d is TrustDomain => Boolean(d));

  await assertStandbyTrustDomain(ctx, {
    policy,
    action: 'auto_switch',
    sessionId: 'worker-dispatch',
    ...(overrideCtx.matterId && { matterId: overrideCtx.matterId }),
    ...(strictestSourceDomain && { persistedTrustDomain: strictestSourceDomain }),
    sourceAgent: effectiveSourceAgent,
    sourceProvider: effectiveSourceProvider,
    targetAgent: targetSlot.agent,
    targetProvider: targetSlot.provider,
    targetFallbackTrustDomain: targetSlot.trustDomain,
  });

  const activeExhaustions = ctx.host.listQuotaExhaustions?.() ?? [];
  if (isSlotActivelyExhausted(targetSlot, activeExhaustions, ctx.now())) {
    await ctx.recordEvent({
      kind: 'candidate_unavailable',
      ...(overrideCtx.matterId && { matterId: overrideCtx.matterId }),
      originChannelKey: workerDuty.originChannelKey,
      targetChannelKey: workerDuty.standbyChannelKey,
      reason: 'standby_worker_cooling',
      detail: `worker override blocked because standby worker ${workerDuty.standbyChannelKey} is cooling`,
    });
    throw new PierError(
      'standby_worker_unavailable',
      '替补方案的干活通道当前也已耗尽额度，无法自动改派。',
      409,
    );
  }

  return {
    agent: targetSlot.agent,
    provider: targetSlot.provider,
    ...(targetSlot.model && { model: targetSlot.model }),
    ...(targetSlot.effort && { effort: targetSlot.effort }),
    reason: 'standby_worker_override',
  };
}
