import { parseStoredMaintenance } from '../upgrade-state.ts';
import { duringMaintenance } from '@ai-pier/core';
import { messageIdentity, normalizeIdentitySettings } from './message-identity.ts';
import { createHash, randomBytes } from 'node:crypto';
import {
  PierError,
  normalizeSourceIssueSeverity,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type {
  JoinedHub,
  PairedDevice,
  PendingPair,
  RemoteOperationRoute,
  VerifiedDeviceEndpoint,
} from './types.ts';

export const deviceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const INVITATION_TTL_MS = 600_000;

export function digestSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateCredential(): string {
  return randomBytes(32).toString('base64url');
}

export function assertValidDeviceId(id: string): void {
  if (!deviceIdPattern.test(id)) throw new Error('Invalid stored device identity');
}

export function assertHubNotJoined(
  joined: JoinedHub | undefined,
  action: 'issue' | 'redeem' | 'enroll',
): void {
  if (!joined) return;
  if (action === 'issue') {
    throw new PierError('node_not_hub', '此设备已加入其他工作区，不能创建配对码。', 409);
  }
  throw new PierError('node_not_hub', '此设备不是汇总中心。', 409);
}

export function validateDeviceIdentity(id: string, hubId: string, name: string): string {
  const trimmedName = name.trim();
  if (!deviceIdPattern.test(id) || id === hubId || !trimmedName || trimmedName.length > 128) {
    throw new PierError('invalid_device', '设备身份无效。', 400);
  }
  return trimmedName;
}

export function validateEnrollInput(
  id: string,
  hubId: string,
  name: string,
  ownerId?: string,
): { trimmedName: string; owner: string | null } {
  const trimmedName = validateDeviceIdentity(id, hubId, name);
  const owner = ownerId?.trim() || null;
  if (owner && owner.length > 256) {
    throw new PierError('invalid_owner', '设备归属标识无效。', 400);
  }
  return { trimmedName, owner };
}

export function validateDeviceName(label: string): string {
  const name = label.trim();
  if (!name || name.length > 128) {
    throw new PierError('invalid_device_name', '请输入 1 至 128 个字符的设备名称。', 400);
  }
  return name;
}

export function assertDeviceOwnerCompatible(
  existingOwnerId: string | null | undefined,
  targetOwnerId: string | null | undefined,
): void {
  const existingOwner = existingOwnerId ?? null;
  const targetOwner = targetOwnerId ?? null;
  if (existingOwner !== targetOwner) {
    throw new PierError('device_owner_conflict', '该设备已绑定至其他用户，请先解除原绑定。', 409);
  }
}

export function normalizeDeviceMetadata(meta: {
  platform?: string;
  nodeVersion?: string;
}): { platform: string | null; nodeVersion: string | null } | undefined {
  const platform = meta.platform?.trim().slice(0, 64) || null;
  const nodeVersion = meta.nodeVersion?.trim().slice(0, 32) || null;
  if (!platform && !nodeVersion) return undefined;
  return { platform, nodeVersion };
}

export function normalizeVerifiedPin(pin: string | null | undefined): string | null {
  if (!pin) return null;
  const trimmed = pin.trim().slice(0, 128);
  return trimmed || null;
}

export function normalizeVerifiedOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  const trimmed = origin.trim().slice(0, 2048);
  return trimmed || null;
}

export function resolveStoredEndpoint(
  primary?: VerifiedDeviceEndpoint,
  fallback?: VerifiedDeviceEndpoint,
): { update: boolean; origin: string | null; pin: string | null } {
  const chosen =
    primary && (primary.origin !== undefined || primary.pin !== undefined)
      ? primary
      : fallback && (fallback.origin !== undefined || fallback.pin !== undefined)
        ? fallback
        : undefined;
  if (!chosen) return { update: false, origin: null, pin: null };
  return {
    update: true,
    origin: normalizeVerifiedOrigin(chosen.origin),
    pin: normalizeVerifiedPin(chosen.pin),
  };
}

export function mergeDeviceSnapshot(
  previousSessions: readonly Session[],
  incomingSessions: readonly Session[],
  issues: SessionList['issues'],
): Session[] {
  const failed = new Set(
    issues
      .filter((issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error')
      .map((issue) => issue.agent),
  );
  return [
    ...incomingSessions.filter((session) => !failed.has(session.agent)),
    ...previousSessions.filter((session) => failed.has(session.agent)),
  ];
}

export function selectOfflineDevicesToPrune(
  devices: readonly PairedDevice[],
  maxAgeMs: number,
  isOnline: (id: string) => boolean,
  nowMs = Date.now(),
): PairedDevice[] {
  const cutoff = nowMs - Math.max(0, maxAgeMs);
  const candidates: PairedDevice[] = [];
  for (const device of devices) {
    if (isOnline(device.id) || duringMaintenance(device.maintenance)) continue;
    const seenMs = device.lastSeen ? Date.parse(device.lastSeen) : 0;
    if (Number.isNaN(seenMs) || seenMs <= cutoff) {
      candidates.push(device);
    }
  }
  return candidates;
}

export function computeRemoteOperationDigest(
  device: string,
  session: string,
  kind: string,
  payload: unknown,
): string {
  if (kind === 'message' && payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const normalized: Record<string, unknown> = { ...rec };
    if (typeof rec.text === 'string') {
      normalized.text = messageIdentity(rec.text);
    }
    if (rec.settings && typeof rec.settings === 'object') {
      const canonical = normalizeIdentitySettings(
        rec.settings as import('@ai-pier/core').ReplySettings,
      );
      if (canonical) normalized.settings = canonical;
    }
    payload = normalized;
  }
  return digestSecret(JSON.stringify([device, session, kind, payload]));
}

export function assertRemoteOperationMatches(
  saved: RemoteOperationRoute,
  device: string,
  session: string,
  digest: string,
): void {
  if (saved.device !== device || saved.session !== session || saved.digest !== digest) {
    throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
  }
}

export function validateExistingPendingPair(
  pending: PendingPair,
  origin: string,
  id: string,
  code: string,
  pin?: string,
): PendingPair {
  if (
    pending.origin !== origin ||
    pending.id !== id ||
    pending.code !== code ||
    pending.pin !== pin
  ) {
    throw new PierError('pair_pending', '已有未确认的配对，请使用原配对链接继续。', 409);
  }
  return pending;
}

export function createPendingPair(
  origin: string,
  id: string,
  code: string,
  pin?: string,
): PendingPair {
  return { origin, id, code, token: generateCredential(), ...(pin && { pin }) };
}

export function assertCanJoinHub(
  existingJoined: JoinedHub | undefined,
  hub: JoinedHub,
  existingDeviceCount: number,
): void {
  if (existingJoined && existingJoined.id !== hub.id) {
    throw new PierError('already_joined', '此设备已加入其他工作区。', 409);
  }
  if (existingDeviceCount > 0) {
    throw new PierError(
      'hub_has_devices',
      '此设备已是其他设备的中心，不能直接加入另一个中心。',
      409,
    );
  }
}

export function parseEventCursorValue(raw: string | undefined, epoch: string): number | undefined {
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as { epoch?: unknown; cursor?: unknown };
  if (parsed.epoch === epoch && Number.isSafeInteger(parsed.cursor) && Number(parsed.cursor) >= 0) {
    return Number(parsed.cursor);
  }
  return undefined;
}

export interface RawDeviceRow {
  id: unknown;
  name: unknown;
  owner_id: unknown;
  platform: unknown;
  node_version: unknown;
  last_verified_origin?: unknown;
  last_verified_pin?: unknown;
  maintenance?: unknown;
  last_seen: unknown;
  sessions: unknown;
  issues: unknown;
}

export function mapDeviceRow(row: RawDeviceRow): PairedDevice {
  const maintenance = row.maintenance ? parseStoredMaintenance(String(row.maintenance)) : undefined;
  return {
    ...(maintenance && { maintenance }),
    id: String(row.id),
    name: String(row.name),
    ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
    ...(row.platform ? { platform: String(row.platform) } : {}),
    ...(row.node_version ? { nodeVersion: String(row.node_version) } : {}),
    ...(row.last_verified_origin ? { lastVerifiedOrigin: String(row.last_verified_origin) } : {}),
    ...(row.last_verified_pin ? { lastVerifiedPin: String(row.last_verified_pin) } : {}),
    ...(row.last_seen ? { lastSeen: String(row.last_seen) } : {}),
    sessions: JSON.parse(String(row.sessions)) as Session[],
    issues: JSON.parse(String(row.issues)) as SessionList['issues'],
  };
}
