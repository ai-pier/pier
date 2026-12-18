import { PierError, type LocalQuotaService, type SessionQuotaAttribution } from '@ai-pier/core';
import { DeviceHub, parseRemote } from './device-hub.ts';
import { quotaAttributionSchema } from './quota-schema.ts';

/** Remote source remains the owner. No local-native fallback on missing capability or device failure. */
export async function readFederatedQuotaAttribution(
  hub: DeviceHub,
  local: LocalQuotaService,
  id: string,
): Promise<SessionQuotaAttribution> {
  const ref = parseRemote(id);
  if (!ref) return local.attribution(id);
  const device = await hub.store.get(ref.device);
  if (!device) throw new PierError('session_not_found', 'Device is unpaired or unavailable', 404);
  const split = ref.session.lastIndexOf('.');
  const sourceBindingId = ref.session.slice(0, split);
  if (!hub.online(ref.device))
    return {
      sessionId: id,
      deviceId: ref.device,
      sourceBindingId,
      agent: device.sessions.find((session) => session.id === ref.session)?.agent ?? 'unknown',
      observedAt: new Date().toISOString(),
      channel: 'unknown',
      reason: 'source-unavailable',
    };
  const raw: unknown = await hub.call(ref.device, 'quotaAttribution', { id: ref.session });
  if (Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024)
    throw new PierError('quota_protocol_error', 'Quota attribution envelope too large', 502);
  const result = quotaAttributionSchema.safeParse(raw);
  if (
    !result.success ||
    result.data.sessionId !== ref.session ||
    result.data.deviceId !== ref.device ||
    result.data.sourceBindingId !== sourceBindingId ||
    ('quotaTarget' in result.data &&
      result.data.quotaTarget &&
      (result.data.quotaTarget.deviceId !== ref.device ||
        result.data.quotaTarget.sourceBindingId !== sourceBindingId))
  )
    throw new PierError('quota_protocol_error', 'Invalid source quota attribution envelope', 502);
  return { ...result.data, sessionId: id };
}
