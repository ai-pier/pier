import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
  ProviderProfile,
} from '@ai-pier/core';
import type {
  ExtensionProviderDefinition,
  ProviderExtensionCallContext,
} from '@ai-pier/core/runtime';

/** Per-definition owner. Never redirects a provider read to a runtime's native account. */
export interface ProviderQuotaReader {
  list(): readonly ProviderProfile[];
  scope(providerId: string, sourceBindingId: string): Promise<LocalQuotaScope | undefined>;
  capabilities(providerId: string): QuotaCapabilities;
  read(
    providerId: string,
    sourceBindingId: string,
    options: QuotaReadOptions,
  ): Promise<LocalQuotaReadResult>;
}
export function createProviderQuotaReader(
  list: () => readonly ProviderProfile[],
  definition: (id: string) => ExtensionProviderDefinition | undefined,
  getContext?: () => ProviderExtensionCallContext | undefined,
): ProviderQuotaReader {
  return {
    list,
    scope: async (id, sourceBindingId) => {
      try {
        return await definition(id)?.quotaScope?.(sourceBindingId, getContext?.());
      } catch {
        return undefined;
      }
    },
    capabilities: (id) =>
      definition(id)?.quotaCapabilities ?? { passive: false, active: 'unsupported' },
    async read(id, sourceBindingId, options) {
      options.signal?.throwIfAborted();
      const owner = definition(id);
      if (!owner?.readQuota) return { kind: 'unavailable', reason: 'unsupported' };
      return owner.readQuota({ ...options, sourceBindingId }, getContext?.());
    },
  };
}
