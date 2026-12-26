import type { ProviderProfile } from '@ai-pier/core';
import { formatChannelLabel } from './attribution.ts';
import {
  nonNegativeInt,
  type UsageAccuracy,
  type UsageChannelKind,
  type UsageDeltaCallItem,
  type UsageDeviceStatus,
  type UsageDeviceSyncStatus,
  type UsageFilterParams,
  type UsageGroupBy,
  type UsageHeatmapDay,
  type UsageRangePreset,
} from './model.ts';
import type { StoredDeviceSyncState } from './store-types.ts';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export type NumericLike = number | string | bigint | null | undefined;

export function parseIntNum(value: NumericLike): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function parseNullableInt(value: NumericLike): number | null {
  if (value === null || value === undefined) return null;
  const parsed = parseIntNum(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function safeTimezone(tz?: string): string {
  const candidate = (tz ?? '').trim();
  if (!candidate) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function getLocalDateParts(
  tsMs: number,
  tz: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(tsMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { year, month, day, hour, minute };
}

export function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatLocalDay(tsMs: number, tz: string): string {
  if (tz === 'UTC') return new Date(tsMs).toISOString().slice(0, 10);
  const { year, month, day } = getLocalDateParts(tsMs, tz);
  return formatDateKey(year, month, day);
}

export function formatLocalHour(tsMs: number, tz: string): string {
  if (tz === 'UTC') return new Date(tsMs).toISOString().slice(0, 13) + ':00';
  const { year, month, day, hour } = getLocalDateParts(tsMs, tz);
  return `${formatDateKey(year, month, day)}T${String(hour).padStart(2, '0')}:00`;
}

/** Find UTC epoch ms corresponding to 00:00:00 local time on the calendar date containing `tsMs` in `tz`. */
export function startOfLocalDayMs(tsMs: number, tz: string): number {
  if (tz === 'UTC') return Math.floor(tsMs / DAY_MS) * DAY_MS;
  const { year, month, day } = getLocalDateParts(tsMs, tz);
  const targetUtcGuess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const asUtc = (p: ReturnType<typeof getLocalDateParts>) =>
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  let adjusted = targetUtcGuess - (asUtc(getLocalDateParts(targetUtcGuess, tz)) - targetUtcGuess);
  const verify = getLocalDateParts(adjusted, tz);
  if (
    verify.year !== year ||
    verify.month !== month ||
    verify.day !== day ||
    verify.hour !== 0 ||
    verify.minute !== 0
  ) {
    adjusted -= asUtc(verify) - targetUtcGuess;
  }
  return adjusted;
}

export function parseTimestampParam(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const relative = /^(\d+)([hdwmy])$/i.exec(trimmed);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const mult =
      unit === 'h'
        ? HOUR_MS
        : unit === 'd'
          ? DAY_MS
          : unit === 'w'
            ? 7 * DAY_MS
            : unit === 'm'
              ? 30 * DAY_MS
              : 365 * DAY_MS;
    return Date.now() - amount * mult;
  }
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length === 10 ? num * 1000 : num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveTimeRange(
  params: Pick<UsageFilterParams, 'range' | 'since' | 'until' | 'tz'>,
  nowMs = Date.now(),
): { sinceMs: number; untilMs: number; tz: string; preset?: UsageRangePreset } {
  const tz = safeTimezone(params.tz);
  const parsedUntil = parseTimestampParam(params.until);
  const untilMs = parsedUntil !== undefined ? parsedUntil : nowMs;
  const parsedSince = parseTimestampParam(params.since);
  if (parsedSince !== undefined) {
    return { sinceMs: Math.min(parsedSince, untilMs), untilMs, tz };
  }

  const preset: UsageRangePreset = params.range ?? '30d';
  const todayStart = startOfLocalDayMs(untilMs, tz);
  let sinceMs: number;
  switch (preset) {
    case 'today':
      sinceMs = todayStart;
      break;
    case '7d':
      sinceMs = todayStart - 6 * DAY_MS;
      break;
    case '30d':
      sinceMs = todayStart - 29 * DAY_MS;
      break;
    case '90d':
      sinceMs = todayStart - 89 * DAY_MS;
      break;
    case '365d':
      sinceMs = todayStart - 364 * DAY_MS;
      break;
    case 'all':
      sinceMs = 0;
      break;
  }
  return { sinceMs, untilMs, tz, preset };
}

export function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export function floorHour(tsMs: number): number {
  return Math.floor(tsMs / HOUR_MS) * HOUR_MS;
}

export function floorDay(tsMs: number): number {
  return Math.floor(tsMs / DAY_MS) * DAY_MS;
}

export function computeHeatmapLevels(
  days: Array<{ date: string; totalTokens: number; callCount: number }>,
): UsageHeatmapDay[] {
  const nonZero = days
    .map((d) => d.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  if (nonZero.length === 0) {
    return days.map((d) => ({ ...d, level: 0 }));
  }
  const q1 = nonZero[Math.floor(nonZero.length * 0.25)] ?? 1;
  const q2 = nonZero[Math.floor(nonZero.length * 0.5)] ?? q1;
  const q3 = nonZero[Math.floor(nonZero.length * 0.75)] ?? q2;
  return days.map((d) => {
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (d.totalTokens > 0) {
      if (d.totalTokens >= q3 && q3 > 0) level = 4;
      else if (d.totalTokens >= q2 && q2 > 0) level = 3;
      else if (d.totalTokens >= q1 && q1 > 0) level = 2;
      else level = 1;
    }
    return { ...d, level };
  });
}

export function rollupGroupColumn(groupBy: Exclude<UsageGroupBy, 'session'>): string {
  switch (groupBy) {
    case 'channel':
      return 'channel_id';
    case 'runtime':
      return 'runtime';
    case 'model':
      return 'canonical_model';
    case 'device':
      return 'device_id';
    case 'project':
      return 'project_key';
  }
}

export function callsGroupColumn(groupBy: UsageGroupBy): string {
  switch (groupBy) {
    case 'channel':
      return 'channel_id';
    case 'runtime':
      return 'runtime';
    case 'model':
      return 'canonical_model';
    case 'device':
      return 'device_id';
    case 'project':
      return 'project_key';
    case 'session':
      return 'COALESCE(parent_session_id, session_id)';
  }
}

export function channelMetadata(
  channelId: string,
  providersById?: ReadonlyMap<string, ProviderProfile>,
): { label: string; wireApi?: string; endpointHost?: string } {
  const label = formatChannelLabel(channelId, providersById);
  if (channelId.startsWith('provider:')) {
    const pid = channelId.slice('provider:'.length);
    const profile = providersById?.get(pid);
    if (profile) {
      let endpointHost: string | undefined;
      if (profile.baseUrl) {
        try {
          endpointHost = new URL(profile.baseUrl).host || undefined;
        } catch {
          endpointHost = undefined;
        }
      }
      return {
        label: profile.label,
        ...(profile.wireApi && { wireApi: profile.wireApi }),
        ...(endpointHost && { endpointHost }),
      };
    }
  }
  return { label };
}

export function deviceGroupMetadata(
  deviceId: string,
  devicesById?: ReadonlyMap<string, UsageDeviceStatus>,
): {
  label: string;
  online?: boolean;
  local?: boolean;
  syncStatus?: UsageDeviceSyncStatus;
  lastSyncedAt?: string | null;
  lastSeenAt?: string | null;
  syncError?: string;
} {
  const info = devicesById?.get(deviceId);
  if (info) {
    return {
      label: info.name,
      online: info.online,
      local: info.local,
      syncStatus: info.syncStatus,
      lastSyncedAt: info.lastSyncedAt,
      lastSeenAt: info.lastSeenAt,
      ...(info.error && { syncError: info.error }),
    };
  }
  return { label: deviceId === 'local' ? 'Local' : deviceId };
}

export type DeviceSyncRowLike = {
  device_id: string;
  device_name: string;
  role: string;
  is_local: number | string | boolean;
  owner_id: string | null;
  platform: string | null;
  last_cursor: NumericLike;
  node_epoch: string | null;
  pending_epoch?: string | null;
  pending_cursor?: NumericLike;
  reconcile_generation?: NumericLike;
  last_sync_at: string | null;
  last_success_at: string | null;
  last_seen_at: string | null;
  last_sync_duration_ms: NumericLike;
  calls_synced_total: NumericLike;
  files_tracked: NumericLike;
  runtimes_json: string;
  last_error: string | null;
  last_error_code: string | null;
  status: string;
};

export function mapDeviceSyncRow(row: DeviceSyncRowLike): StoredDeviceSyncState {
  let runtimesScanned: string[] = [];
  try {
    const parsed = JSON.parse(row.runtimes_json);
    if (Array.isArray(parsed)) {
      runtimesScanned = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    runtimesScanned = [];
  }
  return {
    deviceId: row.device_id,
    deviceName: row.device_name,
    role: row.role === 'hub' ? 'hub' : 'node',
    isLocal: row.is_local === true || Number(row.is_local) === 1,
    ownerId: row.owner_id,
    platform: row.platform,
    lastCursor: nonNegativeInt(parseIntNum(row.last_cursor)),
    nodeEpoch: row.node_epoch,
    pendingEpoch: row.pending_epoch ?? null,
    pendingCursor: nonNegativeInt(parseIntNum(row.pending_cursor)),
    reconcileGeneration: nonNegativeInt(parseIntNum(row.reconcile_generation)),
    lastSyncAt: row.last_sync_at,
    lastSuccessAt: row.last_success_at,
    lastSeenAt: row.last_seen_at,
    lastSyncDurationMs: parseNullableInt(row.last_sync_duration_ms),
    callsSyncedTotal: nonNegativeInt(parseIntNum(row.calls_synced_total)),
    filesTracked: nonNegativeInt(parseIntNum(row.files_tracked)),
    runtimesScanned,
    lastError: row.last_error,
    lastErrorCode: row.last_error_code,
    status: row.status as UsageDeviceSyncStatus,
  };
}

export type DeltaRowLike = {
  sync_seq: NumericLike;
  call_key: string;
  ts_ms: NumericLike;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  wire_api: string | null;
  endpoint_host: string | null;
  raw_model: string;
  canonical_model: string;
  session_id: string;
  parent_session_id: string | null;
  project_key: string;
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  reasoning_tokens: NumericLike;
  total_tokens: NumericLike;
  accuracy: string;
  source_kind: string;
};

export function buildDeltaPage(
  rows: readonly DeltaRowLike[],
  limit: number,
  maxBytes: number,
  sinceCursor: number,
): {
  calls: UsageDeltaCallItem[];
  nextCursor: number;
  hasMore: boolean;
  truncatedPage: boolean;
} {
  const sqlHasMore = rows.length > limit;
  const candidates = sqlHasMore ? rows.slice(0, limit) : rows;
  const calls: UsageDeltaCallItem[] = [];
  let accumulatedBytes = 256;
  let truncatedPage = false;

  for (const r of candidates) {
    const item: UsageDeltaCallItem = {
      syncSeq: parseIntNum(r.sync_seq),
      callKey: r.call_key,
      tsMs: parseIntNum(r.ts_ms),
      runtime: r.runtime,
      channelId: r.channel_id,
      channelKind: r.channel_kind as UsageChannelKind,
      ...(r.wire_api && { wireApi: r.wire_api }),
      ...(r.endpoint_host && { endpointHost: r.endpoint_host }),
      rawModel: r.raw_model,
      canonicalModel: r.canonical_model,
      sessionId: r.session_id,
      parentSessionId: r.parent_session_id,
      projectKey: r.project_key,
      inputTokens: parseIntNum(r.input_tokens),
      outputTokens: parseIntNum(r.output_tokens),
      cacheReadTokens: parseIntNum(r.cache_read_tokens),
      cacheWriteTokens: parseIntNum(r.cache_write_tokens),
      cacheWrite1hTokens: parseNullableInt(r.cache_write_1h_tokens),
      reasoningTokens: parseNullableInt(r.reasoning_tokens),
      totalTokens: parseIntNum(r.total_tokens),
      accuracy: r.accuracy as UsageAccuracy,
      sourceKind: r.source_kind,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
    if (calls.length > 0 && accumulatedBytes + itemBytes > maxBytes) {
      truncatedPage = true;
      break;
    }
    calls.push(item);
    accumulatedBytes += itemBytes;
  }

  const nextCursor = calls.length > 0 ? calls[calls.length - 1].syncSeq : sinceCursor;
  return {
    calls,
    nextCursor,
    hasMore: sqlHasMore || truncatedPage,
    truncatedPage,
  };
}
