import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  PierError,
  type DeviceEnrollInput,
  type DeviceEnrollResult,
  type DevicePairRedeemInput,
  type PairHubUplinkInput,
} from '@ai-pier/core';
import { asDevicesStorage } from './storage/sqlite.ts';
import type { DevicesStoreInput } from './storage/types.ts';
import { hubOrigin, validateConsoleUrl } from './hub-origin.ts';
import { hubPost, pairRequest } from './device-tls.ts';

const pairCodePattern = /^[A-Za-z0-9_-]{43}$/;
const pairResponseSchema = z.object({
  hubId: z.string().uuid(),
  consoleUrl: z.string().min(1).max(2048).optional(),
});
const enrollResponseSchema = z.object({
  hubId: z.string().uuid(),
  ownerId: z.string().min(1).max(256).optional(),
  consoleUrl: z.string().min(1).max(2048).optional(),
});

function parsePin(rawPin: string | undefined, origin: string): string | undefined {
  const pin = rawPin?.trim() || undefined;
  if (pin && (!pairCodePattern.test(pin) || !origin.startsWith('https:'))) {
    throw new PierError('invalid_pin', '证书指纹无效。', 400);
  }
  return pin;
}

function parseInvitationLink(invitation: string): {
  origin: string;
  hubId: string;
  code: string;
  pin?: string;
  consoleUrl?: string;
} {
  let link: URL;
  try {
    link = new URL(invitation.trim());
  } catch {
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  }
  if (link.protocol !== 'pier:' || link.hostname !== 'pair') {
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  }
  const origin = hubOrigin(link.searchParams.get('hub') ?? '');
  const id = z.string().uuid().safeParse(link.searchParams.get('id'));
  const code = z
    .string()
    .regex(pairCodePattern)
    .safeParse(new URLSearchParams(link.hash.slice(1)).get('code'));
  if (!id.success || !code.success) {
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  }
  const pin = parsePin(link.searchParams.get('pin') ?? undefined, origin);
  const consoleUrl = validateConsoleUrl(link.searchParams.get('console') ?? undefined);
  return {
    origin,
    hubId: id.data,
    code: code.data,
    ...(pin && { pin }),
    ...(consoleUrl && { consoleUrl }),
  };
}

export function invitationLink(
  origin: string,
  hubId: string,
  code: string,
  pin?: string,
  consoleUrl?: string,
) {
  const link = new URL('pier://pair');
  link.searchParams.set('hub', hubOrigin(origin));
  link.searchParams.set('id', hubId);
  if (pin) link.searchParams.set('pin', pin);
  const safeConsole = validateConsoleUrl(consoleUrl);
  if (safeConsole) link.searchParams.set('console', safeConsole);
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
  const parsed = parseInvitationLink(invitation);
  if (parsed.hubId === store.id) {
    throw new PierError('invalid_invitation', '配对链接无效。', 400);
  }
  const pending = await store.beginPair(parsed.origin, parsed.hubId, parsed.code, parsed.pin);
  let res: Response;
  try {
    res = await pairRequest(
      parsed.origin,
      { code: parsed.code, deviceId: store.id, name: store.name, token: pending.token },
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
  const value = pairResponseSchema.safeParse(await res.json());
  if (!value.success || value.data.hubId !== parsed.hubId)
    throw new PierError('hub_identity', '工作区身份不匹配。', 502);
  const consoleUrl = validateConsoleUrl(value.data.consoleUrl ?? parsed.consoleUrl);
  await store.join({
    id: parsed.hubId,
    origin: parsed.origin,
    token: pending.token,
    ...(pending.pin && { pin: pending.pin }),
    ...(consoleUrl && { consoleUrl }),
  });
  return { hubId: parsed.hubId, origin: parsed.origin, ...(consoleUrl && { consoleUrl }) };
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
  const pin = parsePin(input.pin, origin);
  const explicitConsoleUrl = validateConsoleUrl(input.consoleUrl);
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
  const value = enrollResponseSchema.safeParse(await res.json());
  if (!value.success || value.data.hubId === store.id)
    throw new PierError('hub_identity', '中心服务身份响应无效。', 502);
  const consoleUrl = explicitConsoleUrl ?? validateConsoleUrl(value.data.consoleUrl);
  await store.join({
    id: value.data.hubId,
    origin,
    token: deviceToken,
    ...(pin && { pin }),
    ...(consoleUrl && { consoleUrl }),
  });
  return {
    hubId: value.data.hubId,
    origin,
    ...(value.data.ownerId && { ownerId: value.data.ownerId }),
    ...(consoleUrl && { consoleUrl }),
  };
}

/** Pair this device with a Hub using a short one-time pair code issued from the Hub Web/API (no browser SSO cookie needed). */
export async function pairWithCode(
  storeInput: DevicesStoreInput,
  input: DevicePairRedeemInput,
): Promise<{ hubId: string; origin: string; consoleUrl?: string }> {
  const store = asDevicesStorage(storeInput);
  if ((await store.list()).length)
    throw new PierError(
      'hub_has_devices',
      '此设备已是其他设备的中心，不能直接加入另一个中心。',
      409,
    );
  const origin = hubOrigin(input.origin);
  const code = input.code.trim();
  if (!pairCodePattern.test(code)) throw new PierError('invalid_invitation', '配对码无效。', 400);
  const pin = parsePin(input.pin, origin);
  const explicitConsoleUrl = validateConsoleUrl(input.consoleUrl);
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
  const value = pairResponseSchema.safeParse(await res.json());
  if (!value.success || value.data.hubId === store.id)
    throw new PierError('hub_identity', '中心服务身份响应无效。', 502);
  const consoleUrl = explicitConsoleUrl ?? validateConsoleUrl(value.data.consoleUrl);
  await store.join({
    id: value.data.hubId,
    origin,
    token: deviceToken,
    ...(pin && { pin }),
    ...(consoleUrl && { consoleUrl }),
  });
  return { hubId: value.data.hubId, origin, ...(consoleUrl && { consoleUrl }) };
}

export interface UplinkHandshakeResult {
  hubId: string;
  origin: string;
  deviceId: string;
  token: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
}

/**
 * Perform real device-pair or device-enroll handshake against a target Hub for a Multi-Hub Uplink
 * without altering local Hub role (`joined_hub`) or checking local child devices.
 */
export async function handshakeHubUplink(
  storeInput: DevicesStoreInput,
  input: PairHubUplinkInput,
): Promise<UplinkHandshakeResult> {
  const store = asDevicesStorage(storeInput);
  const explicitConsoleUrl = validateConsoleUrl(input.consoleUrl);
  const explicitName = input.name?.trim().slice(0, 128) || undefined;
  const deviceName = explicitName ?? store.name;
  const deviceToken = randomBytes(32).toString('base64url');

  let origin: string;
  let pin: string | undefined;
  let expectedHubId: string | undefined;
  let code: string | undefined;
  let authToken: string | undefined;
  let inviteConsoleUrl: string | undefined;

  if (input.invitation?.trim()) {
    const parsed = parseInvitationLink(input.invitation);
    origin = parsed.origin;
    expectedHubId = parsed.hubId;
    code = parsed.code;
    pin = parsePin(input.pin ?? parsed.pin, origin);
    inviteConsoleUrl = parsed.consoleUrl;
  } else {
    if (!input.origin?.trim()) {
      throw new PierError('invalid_request', '请提供目标中心地址或完整配对链接。', 400);
    }
    origin = hubOrigin(input.origin);
    pin = parsePin(input.pin, origin);
    if (input.code?.trim()) {
      code = input.code.trim();
      if (!pairCodePattern.test(code)) {
        throw new PierError('invalid_invitation', '配对码无效。', 400);
      }
    } else if (input.token?.trim()) {
      authToken = input.token.trim();
    } else {
      throw new PierError(
        'invalid_request',
        '请提供配对码（code）、授权令牌（token）或配对链接。',
        400,
      );
    }
  }

  // Reuse stable deviceId if an uplink to this hub/origin already exists, otherwise reuse store.id.
  const existingUplinks = await store.listUplinks();
  const matched = existingUplinks.find(
    (item) =>
      item.origin === origin || (expectedHubId !== undefined && item.hubId === expectedHubId),
  );
  const deviceId = matched?.deviceId ?? store.id;

  let res: Response;
  if (code) {
    try {
      res = await pairRequest(
        origin,
        { code, deviceId, name: deviceName, token: deviceToken },
        pin,
      );
    } catch {
      throw new PierError('hub_unreachable', '无法安全连接目标中心，请检查地址与证书。', 502);
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new PierError(
        data.error?.code ?? 'pair_failed',
        data.error?.message ?? '目标中心拒绝配对。',
        res.status,
      );
    }
    const parsedRes = pairResponseSchema.safeParse(await res.json());
    if (
      !parsedRes.success ||
      parsedRes.data.hubId === store.id ||
      (expectedHubId && parsedRes.data.hubId !== expectedHubId)
    ) {
      throw new PierError('hub_identity', '目标中心身份响应无效或不匹配。', 502);
    }
    const consoleUrl =
      explicitConsoleUrl ?? validateConsoleUrl(parsedRes.data.consoleUrl ?? inviteConsoleUrl);
    return {
      hubId: parsedRes.data.hubId,
      origin,
      deviceId,
      token: deviceToken,
      ...(pin && { pin }),
      ...(explicitName && { name: explicitName }),
      ...(consoleUrl && { consoleUrl }),
    };
  }

  try {
    res = await hubPost(
      origin,
      '/api/device-enroll',
      { deviceId, name: deviceName, token: deviceToken },
      { ...(pin && { pin }), headers: { authorization: 'Bearer ' + authToken! } },
    );
  } catch {
    throw new PierError('hub_unreachable', '无法安全连接目标中心，请检查地址与证书。', 502);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new PierError(
      data.error?.code ?? 'enroll_failed',
      data.error?.message ?? '目标中心拒绝设备入网。',
      res.status,
    );
  }
  const parsedRes = enrollResponseSchema.safeParse(await res.json());
  if (!parsedRes.success || parsedRes.data.hubId === store.id) {
    throw new PierError('hub_identity', '目标中心身份响应无效。', 502);
  }
  const consoleUrl = explicitConsoleUrl ?? validateConsoleUrl(parsedRes.data.consoleUrl);
  return {
    hubId: parsedRes.data.hubId,
    origin,
    deviceId,
    token: deviceToken,
    ...(pin && { pin }),
    ...(explicitName && { name: explicitName }),
    ...(consoleUrl && { consoleUrl }),
  };
}
