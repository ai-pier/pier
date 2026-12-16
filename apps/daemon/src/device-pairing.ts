import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  PierError,
  type DeviceEnrollInput,
  type DeviceEnrollResult,
  type DevicePairRedeemInput,
} from '@ai-pier/core';
import { asDevicesStorage } from './storage/sqlite.ts';
import type { DevicesStoreInput } from './storage/types.ts';
import { hubOrigin } from './device-wire.ts';
import { hubPost, pairRequest } from './device-tls.ts';

export function invitationLink(origin: string, hubId: string, code: string, pin?: string) {
  const link = new URL('pier://pair');
  link.searchParams.set('hub', hubOrigin(origin));
  link.searchParams.set('id', hubId);
  if (pin) link.searchParams.set('pin', pin);
  link.hash = new URLSearchParams({ code }).toString();
  return link.href;
}
export async function joinHub(storeInput: DevicesStoreInput, invitation: string) {
  const store = asDevicesStorage(storeInput);
  if (await store.joined())
    throw new PierError('already_joined', '此设备已加入工作区，请先解除连接。', 409);
  if ((await store.list()).length)
    throw new PierError(
      'hub_has_devices',
      '此设备已是其他设备的中心，不能直接加入另一个中心。',
      409,
    );
  let link: URL;
  try {
    link = new URL(invitation);
  } catch {
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  }
  if (link.protocol !== 'pier:' || link.hostname !== 'pair')
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  const origin = hubOrigin(link.searchParams.get('hub') ?? '');
  const id = z.string().uuid().safeParse(link.searchParams.get('id'));
  const code = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .safeParse(new URLSearchParams(link.hash.slice(1)).get('code'));
  if (!id.success || !code.success || id.data === store.id)
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  const pin = link.searchParams.get('pin') ?? undefined;
  if (pin && (!/^[A-Za-z0-9_-]{43}$/.test(pin) || !origin.startsWith('https:')))
    throw new PierError('invalid_pin', '配对链接的证书指纹无效。', 400);
  const pending = await store.beginPair(origin, id.data, code.data, pin);
  let res: Response;
  try {
    res = await pairRequest(
      origin,
      { code: code.data, deviceId: store.id, name: store.name, token: pending.token },
      pending.pin,
    );
  } catch {
    throw new PierError('hub_unreachable', '无法安全连接工作区，请检查地址与证书。', 502);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (['pair_expired', 'device_exists'].includes(data.error?.code))
      await store.clearRejectedPair(pending);
    throw new PierError(
      data.error?.code ?? 'pair_failed',
      data.error?.message ?? '工作区拒绝配对。',
      res.status,
    );
  }
  const value = z.object({ hubId: z.string().uuid() }).safeParse(await res.json());
  if (!value.success || value.data.hubId !== id.data)
    throw new PierError('hub_identity', '工作区身份不匹配。', 502);
  await store.join({
    id: id.data,
    origin,
    token: pending.token,
    ...(pending.pin && { pin: pending.pin }),
  });
  return { hubId: id.data, origin };
}

/** Enroll this device directly into a managed/multi-user Hub using a host auth token (e.g. SSO/service token). */
export async function enrollWithHub(
  storeInput: DevicesStoreInput,
  input: DeviceEnrollInput,
): Promise<DeviceEnrollResult> {
  const store = asDevicesStorage(storeInput);
  if ((await store.list()).length)
    throw new PierError(
      'hub_has_devices',
      '此设备已是其他设备的中心，不能直接加入另一个中心。',
      409,
    );
  const origin = hubOrigin(input.origin);
  const authToken = input.authToken.trim();
  if (!authToken) throw new PierError('unauthorized', '缺少入网授权凭证。', 401);
  const pin = input.pin?.trim() || undefined;
  if (pin && (!/^[A-Za-z0-9_-]{43}$/.test(pin) || !origin.startsWith('https:')))
    throw new PierError('invalid_pin', '证书指纹无效。', 400);
  const existing = await store.joined();
  if (existing && existing.origin !== origin)
    throw new PierError('already_joined', '此设备已加入其他工作区，请先解除连接。', 409);
  const deviceToken = randomBytes(32).toString('base64url');
  const deviceName = (input.name?.trim() || store.name).slice(0, 128);
  let res: Response;
  try {
    res = await hubPost(
      origin,
      '/api/device-enroll',
      { deviceId: store.id, name: deviceName, token: deviceToken },
      { ...(pin && { pin }), headers: { authorization: 'Bearer ' + authToken } },
    );
  } catch {
    throw new PierError('hub_unreachable', '无法安全连接中心服务，请检查地址与证书。', 502);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new PierError(
      data.error?.code ?? 'enroll_failed',
      data.error?.message ?? '中心服务拒绝设备入网。',
      res.status,
    );
  }
  const value = z
    .object({
      hubId: z.string().uuid(),
      ownerId: z.string().min(1).max(256).optional(),
    })
    .safeParse(await res.json());
  if (!value.success || value.data.hubId === store.id)
    throw new PierError('hub_identity', '中心服务身份响应无效。', 502);
  await store.join({
    id: value.data.hubId,
    origin,
    token: deviceToken,
    ...(pin && { pin }),
  });
  return {
    hubId: value.data.hubId,
    origin,
    ...(value.data.ownerId && { ownerId: value.data.ownerId }),
  };
}

/** Pair this device with a Hub using a short one-time pair code issued from the Hub Web/API (no browser SSO cookie needed). */
export async function pairWithCode(
  storeInput: DevicesStoreInput,
  input: DevicePairRedeemInput,
): Promise<{ hubId: string; origin: string }> {
  const store = asDevicesStorage(storeInput);
  if ((await store.list()).length)
    throw new PierError(
      'hub_has_devices',
      '此设备已是其他设备的中心，不能直接加入另一个中心。',
      409,
    );
  const origin = hubOrigin(input.origin);
  const code = input.code.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(code))
    throw new PierError('invalid_invitation', '配对码无效。', 400);
  const pin = input.pin?.trim() || undefined;
  if (pin && (!/^[A-Za-z0-9_-]{43}$/.test(pin) || !origin.startsWith('https:')))
    throw new PierError('invalid_pin', '证书指纹无效。', 400);
  const existing = await store.joined();
  if (existing && existing.origin !== origin)
    throw new PierError('already_joined', '此设备已加入其他工作区，请先解除连接。', 409);
  const deviceToken = randomBytes(32).toString('base64url');
  const deviceName = (input.name?.trim() || store.name).slice(0, 128);
  let res: Response;
  try {
    res = await pairRequest(
      origin,
      { code, deviceId: store.id, name: deviceName, token: deviceToken },
      pin,
    );
  } catch {
    throw new PierError('hub_unreachable', '无法安全连接中心服务，请检查地址与证书。', 502);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new PierError(
      data.error?.code ?? 'pair_failed',
      data.error?.message ?? '中心服务拒绝配对。',
      res.status,
    );
  }
  const value = z.object({ hubId: z.string().uuid() }).safeParse(await res.json());
  if (!value.success || value.data.hubId === store.id)
    throw new PierError('hub_identity', '中心服务身份响应无效。', 502);
  await store.join({
    id: value.data.hubId,
    origin,
    token: deviceToken,
    ...(pin && { pin }),
  });
  return { hubId: value.data.hubId, origin };
}
