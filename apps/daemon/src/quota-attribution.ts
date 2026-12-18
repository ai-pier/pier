import {
  nativeProviderId,
  type QuotaTarget,
  type SessionQuotaAttribution,
  type LocalQuotaScope,
} from '@ai-pier/core';
import type { SessionQuotaBinding } from '@ai-pier/core';
import type { ProviderQuotaReader } from './provider-quota.ts';
import {
  localQuotaAttributionSchema,
  quotaAttributionSchema,
  quotaScopeSchema,
} from './quota-schema.ts';

/** Merge the two independent facts, never infer native from a missing host assignment. */
export async function resolveQuotaAttribution(
  sessionId: string,
  deviceId: string,
  { binding, nativeId }: SessionQuotaBinding,
  providers: ProviderQuotaReader,
): Promise<SessionQuotaAttribution> {
  const source = localQuotaAttributionSchema.parse(await binding.readQuotaAttribution(nativeId));
  const base = {
    sessionId,
    deviceId,
    sourceBindingId: binding.sourceBindingId,
    agent: binding.agent,
    observedAt: source.observedAt,
    ...(source.model && { model: source.model }),
  };
  const host = binding.assignedProvider(nativeId);
  const unknown = (
    reason: 'missing-provenance' | 'conflict' | 'source-unavailable',
  ): SessionQuotaAttribution => ({ ...base, channel: 'unknown', reason });
  const providerAttribution = async (
    providerId: string,
    sourceScope?: LocalQuotaScope,
  ): Promise<SessionQuotaAttribution> => {
    const profile = providers.list().find((p) => p.id === providerId && p.mode === 'proxy');
    if (!profile) return unknown('missing-provenance');
    // The provider definition, not the runtime, owns provider account scope and capability facts.
    const scope = await providers.scope(providerId, binding.sourceBindingId);
    if (scope) quotaScopeSchema.parse(scope);
    if (
      sourceScope &&
      scope &&
      (sourceScope.quotaScopeId !== scope.quotaScopeId ||
        sourceScope.accountGeneration !== scope.accountGeneration)
    )
      return unknown('conflict');
    const capabilities = providers.capabilities(providerId);
    const quotaTarget: QuotaTarget | undefined =
      scope &&
      (capabilities.passive ||
        capabilities.active === 'supported' ||
        capabilities.active === 'experimental')
        ? {
            deviceId,
            sourceBindingId: binding.sourceBindingId,
            owner: { kind: 'provider', providerId },
            ...scope,
          }
        : undefined;
    return quotaAttributionSchema.parse({
      ...base,
      channel: 'provider',
      providerId: profile.id,
      providerLabel: profile.label,
      ...(quotaTarget && { quotaTarget }),
    });
  };
  if (source.channel === 'unknown') {
    if (source.reason === 'missing-provenance' && host === nativeProviderId)
      return { ...base, channel: 'native', nativeMode: 'unknown' };
    if (source.reason === 'missing-provenance' && host && host !== nativeProviderId)
      return providerAttribution(host);
    return unknown(source.reason);
  }
  if (source.channel === 'external-gateway') {
    if (host && host !== nativeProviderId) return unknown('conflict');
    return { ...base, channel: 'external-gateway', reason: source.reason };
  }
  if (source.channel === 'provider') {
    if (host && host !== source.providerId) return unknown('conflict');
    return providerAttribution(source.providerId, source.scope);
  }
  if (host && host !== nativeProviderId) return unknown('conflict');
  const currentScope = await binding.quotaScope();
  const verified =
    source.scope &&
    currentScope &&
    source.scope.quotaScopeId === currentScope.quotaScopeId &&
    source.scope.accountGeneration === currentScope.accountGeneration;
  const quotaTarget: QuotaTarget | undefined =
    verified && source.nativeMode === 'subscription'
      ? {
          deviceId,
          sourceBindingId: binding.sourceBindingId,
          owner: { kind: 'runtime', agent: binding.agent },
          ...source.scope!,
        }
      : undefined;
  return quotaAttributionSchema.parse({
    ...base,
    channel: 'native',
    nativeMode: source.nativeMode,
    ...(quotaTarget && { quotaTarget }),
  });
}
