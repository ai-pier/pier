import type { LocalQuotaService } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { z } from 'zod';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import { localSessionId } from './device-wire.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

export function registerDeviceQuotaHandler(
  serve: DeviceRequestHandler,
  quota: LocalQuotaService,
  options?: { service?: PierService; readonly guard?: UplinkPolicyGuard },
): void {
  if (!quota) throw new Error('Device quota attribution requires an explicit LocalQuotaService');
  serve('quotaAttribution', z.strictObject({ id: localSessionId }), async ({ id }) => {
    const guard = options?.guard;
    if (guard) {
      guard.assertSessionAccess('read');
      guard.assertSessionIdAllowed(id);
      if (guard.hasWorkspaceFilter()) {
        if (!options?.service) {
          guard.assertCwdAllowed(undefined);
        } else {
          const scope = await options.service.resolveObservedScope(id);
          guard.assertCwdAllowed(scope.cwd);
        }
      }
    }
    return quota.attribution(id);
  });
}
