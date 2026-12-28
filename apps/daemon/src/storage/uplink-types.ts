import type {
  DeviceConnectionError,
  DeviceConnectionState,
  HubUplinkSummary,
  UplinkPolicy,
} from '@ai-pier/core';
import { parseStoredUplinkPolicy } from '../uplink-policy.ts';
import type { MaybePromise } from './types.ts';

/** Full persisted Hub uplink record (backend-only; `token` must never be serialized to HTTP responses). */
export interface StoredHubUplink {
  id: string;
  hubId: string;
  origin: string;
  deviceId: string;
  token: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
  enabled: boolean;
  policy: UplinkPolicy;
  createdAt: string;
  updatedAt: string;
  eventEpoch?: string;
  eventCursor?: number;
}

export interface UpsertHubUplinkInput {
  hubId: string;
  origin: string;
  deviceId?: string;
  token: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
  enabled?: boolean;
  /** Partial policy patch; omitted fields preserve existing policy on re-pair or use defaults on create. */
  policy?: Partial<UplinkPolicy>;
}

export interface UpdateStoredHubUplinkPatch {
  enabled?: boolean;
  name?: string | null;
  consoleUrl?: string | null;
  policy?: UplinkPolicy;
}

export interface RawHubUplinkRow {
  id: unknown;
  hub_id: unknown;
  origin: unknown;
  device_id: unknown;
  token: unknown;
  pin: unknown;
  name: unknown;
  console_url: unknown;
  enabled: unknown;
  policy_json: unknown;
  created_at: unknown;
  updated_at: unknown;
  event_epoch: unknown;
  event_cursor: unknown;
}

export function mapHubUplinkRow(row: RawHubUplinkRow): StoredHubUplink {
  const rawCursor = row.event_cursor;
  const cursorNum =
    rawCursor !== null && rawCursor !== undefined && Number.isSafeInteger(Number(rawCursor))
      ? Number(rawCursor)
      : undefined;
  return {
    id: String(row.id),
    hubId: String(row.hub_id),
    origin: String(row.origin),
    deviceId: String(row.device_id),
    token: String(row.token),
    ...(row.pin ? { pin: String(row.pin) } : {}),
    ...(row.name ? { name: String(row.name) } : {}),
    ...(row.console_url ? { consoleUrl: String(row.console_url) } : {}),
    enabled: Boolean(typeof row.enabled === 'boolean' ? row.enabled : Number(row.enabled)),
    policy: parseStoredUplinkPolicy(String(row.policy_json)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.event_epoch ? { eventEpoch: String(row.event_epoch) } : {}),
    ...(cursorNum !== undefined && cursorNum >= 0 ? { eventCursor: cursorNum } : {}),
  };
}

/** Project a stored uplink record into a public summary (strictly omitting `token` and `pin`). */
export function toHubUplinkSummary(
  uplink: StoredHubUplink,
  connection: DeviceConnectionState,
  lastError?: DeviceConnectionError,
): HubUplinkSummary {
  return {
    id: uplink.id,
    hubId: uplink.hubId,
    origin: uplink.origin,
    deviceId: uplink.deviceId,
    ...(uplink.name && { name: uplink.name }),
    ...(uplink.consoleUrl && { consoleUrl: uplink.consoleUrl }),
    enabled: uplink.enabled,
    policy: uplink.policy,
    connection,
    ...(lastError && { lastError }),
    createdAt: uplink.createdAt,
    updatedAt: uplink.updatedAt,
  };
}

export interface UplinkStorageAsync {
  listUplinks(): Promise<StoredHubUplink[]>;
  getUplink(id: string): Promise<StoredHubUplink | undefined>;
  upsertUplink(input: UpsertHubUplinkInput): Promise<StoredHubUplink>;
  updateUplink(id: string, patch: UpdateStoredHubUplinkPatch): Promise<StoredHubUplink>;
  deleteUplink(id: string): Promise<boolean>;
  uplinkEventCursor(id: string, epoch: string, initial: number): Promise<number>;
  saveUplinkEventCursor(id: string, epoch: string, cursor: number): Promise<void>;
}

export interface UplinkStorageInput {
  listUplinks?(): MaybePromise<StoredHubUplink[]>;
  getUplink?(id: string): MaybePromise<StoredHubUplink | undefined>;
  upsertUplink?(input: UpsertHubUplinkInput): MaybePromise<StoredHubUplink>;
  updateUplink?(id: string, patch: UpdateStoredHubUplinkPatch): MaybePromise<StoredHubUplink>;
  deleteUplink?(id: string): MaybePromise<boolean>;
  uplinkEventCursor?(id: string, epoch: string, initial: number): MaybePromise<number>;
  saveUplinkEventCursor?(id: string, epoch: string, cursor: number): MaybePromise<void>;
}
