import { PierError, sourceIdPattern, type Session } from '@ai-pier/core';
import type { EventStorage } from './storage/event-types.ts';
import type { DevicesStorage } from './storage/types.ts';
import { rpcError, sessionUpsertSchema } from './device-wire.ts';

export interface DeviceSessionUpsertContext {
  deviceId: string;
  rawParams: unknown;
  ready: boolean;
  store: DevicesStorage;
  events?: EventStorage;
  remoteSessionId: (deviceId: string, localId: string) => string;
}

/**
 * Validate and apply a single-session incremental `session.upsert` RPC from a
 * connected device. Forces ownership binding to the authenticated link's `deviceId`
 * to prevent cross-device tampering, atomically updates the device's cached session
 * list, and emits catalog discovery/update events plus a directory revision bump.
 */
export async function handleDeviceSessionUpsert(
  ctx: DeviceSessionUpsertContext,
): Promise<{ ok: true; federatedSessionId: string }> {
  const { deviceId, rawParams, ready, store, events, remoteSessionId } = ctx;
  const parsed = sessionUpsertSchema.safeParse(rawParams);
  if (!parsed.success || !ready || !events) {
    throw rpcError(new PierError('invalid_session', '单条会话增量同步参数无效。', 400));
  }
  const raw = parsed.data.session as Session & Record<string, unknown>;
  const segments = raw.id.split('.');
  if (
    segments.length !== 3 ||
    !sourceIdPattern.test(`${segments[0]}.${segments[1]}`) ||
    segments[2] !== raw.nativeId
  ) {
    throw rpcError(new PierError('invalid_session', '会话 ID 结构与原生会话 ID 不一致。', 400));
  }
  const claimedDevice = raw.device;
  if (claimedDevice !== undefined) {
    const claimedId =
      typeof claimedDevice === 'object' && claimedDevice !== null && 'id' in claimedDevice
        ? (claimedDevice as { id?: unknown }).id
        : undefined;
    if (claimedId !== deviceId) {
      throw rpcError(new PierError('invalid_session', '会话设备归属与当前连接不匹配。', 400));
    }
  }
  const { device: _strippedDevice, ...localFields } = raw;
  const cleanSession = localFields as Session;
  const updated = await store.upsertSession(deviceId, cleanSession);
  if (!updated) {
    throw rpcError(new PierError('device_offline', '设备不存在或已解除配对。', 503));
  }
  await events.deviceCatalog(deviceId, updated.previous ? [updated.previous] : [], [cleanSession], {
    ...(updated.ownerId && { ownerId: updated.ownerId }),
  });
  return { ok: true, federatedSessionId: remoteSessionId(deviceId, cleanSession.id) };
}
