import type { LocalQuotaService } from '@ai-pier/core';
import { z } from 'zod';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import { localSessionId } from './device-wire.ts';

export function registerDeviceQuotaHandler(
  serve: DeviceRequestHandler,
  quota: LocalQuotaService,
): void {
  if (!quota) throw new Error('Device quota attribution requires an explicit LocalQuotaService');
  serve('quotaAttribution', z.strictObject({ id: localSessionId }), async ({ id }) =>
    quota.attribution(id),
  );
}
