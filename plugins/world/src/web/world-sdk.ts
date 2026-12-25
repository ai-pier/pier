import { useMemo } from 'react';
import type { PierWebSdkClient } from '@ai-pier/core/plugin';
import { PierClient, type HudQuotaClient } from '@ai-pier/sdk';

/**
 * Resolves the host-provided authenticated SDK client (`ctx.createSdkClient()`)
 * and exposes a strictly typed `HudQuotaClient` view for `usePierQuotaOverview`.
 */
export function useWorldSdkClients(createSdkClient?: () => PierWebSdkClient): {
  sdkClient: PierWebSdkClient;
  quotaClient: HudQuotaClient;
} {
  const sdkClient = useMemo<PierWebSdkClient>(() => {
    const provided = createSdkClient?.();
    if (provided) return provided;
    const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
    const credentialedFetch: typeof fetch = (input, init) =>
      fetch(input, { ...init, credentials: 'include' });
    return new PierClient({ baseUrl, fetch: credentialedFetch });
  }, [createSdkClient]);

  const quotaClient = useMemo<HudQuotaClient>(
    () => ({
      readQuotaOverview: (options) => {
        const candidate = sdkClient as Partial<HudQuotaClient>;
        if (typeof candidate.readQuotaOverview === 'function') {
          return candidate.readQuotaOverview(options);
        }
        const qs = options?.deviceId ? `?deviceId=${encodeURIComponent(options.deviceId)}` : '';
        return sdkClient.requestJson(`/api/quota/overview${qs}`, { signal: options?.signal });
      },
    }),
    [sdkClient],
  );

  return { sdkClient, quotaClient };
}
