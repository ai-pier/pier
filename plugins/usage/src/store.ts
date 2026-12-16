import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { ProviderProfile } from '@ai-pier/core';
import { formatChannelLabel } from './attribution.ts';
import {
  buildMetrics,
  emptyMetrics,
  nonNegativeInt,
  usageLimits,
  type UsageAccuracy,
  type UsageCallRecord,
  type UsageChannelInfo,
  type UsageChannelKind,
  type UsageChannelsResponse,
  type UsageDeltaCallItem,
  type UsageDeviceStatus,
  type UsageDeviceSyncStatus,
  type UsageFilterParams,
  type UsageGroupBy,
  type UsageHeatmapDay,
  type UsageRangePreset,
  type UsageSessionCallItem,
  type UsageSessionChannelRow,
  type UsageSessionListItem,
  type UsageSessionModelRow,
  type UsageSessionResponse,
  type UsageSessionsQuery,
  type UsageSessionsResponse,
  type UsageSplitBy,
  type UsageSummaryGroup,
  type UsageSummaryQuery,
  type UsageSummaryResponse,
  type UsageTimeseriesBucket,
  type UsageTimeseriesQuery,
  type UsageTimeseriesResponse,
  type UsageTokenMetrics,
} from './model.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface ScanWatermark {
  filePath: string;
  runtime: string;
  rootDir: string;
  inode: string;
  byteOffset: number;
  fileSize: number;
  mtimeMs: number;
  parserStateJson: string | null;
  updatedAt: string;
}

export interface StoredDeviceSyncState {
  deviceId: string;
  deviceName: string;
  role: 'hub' | 'node';
  isLocal: boolean;
  ownerId: string | null;
  platform: string | null;
  lastCursor: number;
  nodeEpoch: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastSeenAt: string | null;
  lastSyncDurationMs: number | null;
  callsSyncedTotal: number;
  filesTracked: number;
  runtimesScanned: string[];
  lastError: string | null;
  lastErrorCode: string | null;
  status: UsageDeviceSyncStatus;
}

export interface QueryScopeOptions {
  /** Undefined for admin (unrestricted); array of permitted Pier session IDs for `role: 'user'`. */
  visibleSessionIds?: readonly string[];
  providersById?: ReadonlyMap<string, ProviderProfile>;
  devicesById?: ReadonlyMap<string, UsageDeviceStatus>;
  devices?: UsageDeviceStatus[];
  lastFederatedSyncAt?: string | null;
  nowMs?: number;
}

interface ExistingCallRow {
  ts_ms: number;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  wire_api: string | null;
  endpoint_host: string | null;
  raw_model: string;
  canonical_model: string;
  device_id: string;
  session_id: string;
  parent_session_id: string | null;
  project_key: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number;
  accuracy: string;
  source_file: string | null;
  source_kind: string;
}

function safeTimezone(tz?: string): string {
  const candidate = (tz ?? '').trim();
  if (!candidate) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return 'UTC';
  }
}

function getLocalDateParts(
  tsMs: number,
  tz: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(new Date(tsMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
  }
  return { year, month, day, hour };
}

function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatLocalDay(tsMs: number, tz: string): string {
  if (tz === 'UTC') return new Date(tsMs).toISOString().slice(0, 10);
  const { year, month, day } = getLocalDateParts(tsMs, tz);
  return formatDateKey(year, month, day);
}

function formatLocalHour(tsMs: number, tz: string): string {
  if (tz === 'UTC') return new Date(tsMs).toISOString().slice(0, 13) + ':00';
  const { year, month, day, hour } = getLocalDateParts(tsMs, tz);
  return `${formatDateKey(year, month, day)}T${String(hour).padStart(2, '0')}:00`;
}

/** Find UTC epoch ms corresponding to 00:00:00 local time on the calendar date containing `tsMs` in `tz`. */
export function startOfLocalDayMs(tsMs: number, tz: string): number {
  if (tz === 'UTC') return Math.floor(tsMs / DAY_MS) * DAY_MS;
  const { year, month, day } = getLocalDateParts(tsMs, tz);
  const targetUtcGuess = Date.UTC(year, month - 1, day, 0, 0, 0);
  // Compute timezone offset at that guess by comparing formatted local time vs UTC.
  const guessLocal = getLocalDateParts(targetUtcGuess, tz);
  const guessAsUtc = Date.UTC(
    guessLocal.year,
    guessLocal.month - 1,
    guessLocal.day,
    guessLocal.hour,
    0,
    0,
  );
  const offsetMs = guessAsUtc - targetUtcGuess;
  let adjusted = targetUtcGuess - offsetMs;
  // Re-verify once for DST boundary stability
  const verify = getLocalDateParts(adjusted, tz);
  if (verify.day !== day || verify.hour !== 0) {
    const verifyAsUtc = Date.UTC(verify.year, verify.month - 1, verify.day, verify.hour, 0, 0);
    adjusted -= verifyAsUtc - targetUtcGuess;
  }
  return adjusted;
}

function parseTimestampParam(raw?: string): number | undefined {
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

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function floorHour(tsMs: number): number {
  return Math.floor(tsMs / HOUR_MS) * HOUR_MS;
}

function floorDay(tsMs: number): number {
  return Math.floor(tsMs / DAY_MS) * DAY_MS;
}

function computeHeatmapLevels(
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

export class UsageStore {
  readonly file: string;
  private readonly db: DatabaseSync;
  private readonly upsertRollupStmt: ReturnType<DatabaseSync['prepare']>;
  private closed = false;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.file = join(stateDir, 'usage.sqlite');
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS scan_watermarks (
        file_path TEXT PRIMARY KEY,
        runtime TEXT NOT NULL,
        root_dir TEXT NOT NULL,
        inode TEXT NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        file_size INTEGER NOT NULL DEFAULT 0,
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        parser_state_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_calls (
        call_key TEXT PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        runtime TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_kind TEXT NOT NULL,
        wire_api TEXT,
        endpoint_host TEXT,
        raw_model TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        device_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_session_id TEXT,
        project_key TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cache_write_1h_tokens INTEGER,
        reasoning_tokens INTEGER,
        total_tokens INTEGER NOT NULL,
        accuracy TEXT NOT NULL CHECK (accuracy IN ('exact', 'estimated')),
        source_file TEXT,
        source_kind TEXT NOT NULL,
        sync_seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_usage_calls_ts ON usage_calls(ts_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_calls_ts_session ON usage_calls(ts_ms, session_id);
      CREATE INDEX IF NOT EXISTS idx_usage_calls_session ON usage_calls(session_id, ts_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_calls_parent ON usage_calls(parent_session_id, ts_ms)
        WHERE parent_session_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_usage_calls_dims
        ON usage_calls(ts_ms, channel_id, runtime, canonical_model, device_id);
      CREATE INDEX IF NOT EXISTS idx_usage_calls_device ON usage_calls(device_id, ts_ms);
      CREATE INDEX IF NOT EXISTS idx_usage_calls_file ON usage_calls(source_file)
        WHERE source_file IS NOT NULL;

      CREATE TABLE IF NOT EXISTS usage_rollups (
        granularity TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
        bucket_ms INTEGER NOT NULL,
        runtime TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_kind TEXT NOT NULL,
        canonical_model TEXT NOT NULL,
        device_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        is_subagent INTEGER NOT NULL DEFAULT 0,
        accuracy TEXT NOT NULL CHECK (accuracy IN ('exact', 'estimated')),
        call_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_known_calls INTEGER NOT NULL DEFAULT 0,
        cache_write_1h_known_calls INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (
          granularity, bucket_ms, runtime, channel_id,
          canonical_model, device_id, project_key, is_subagent, accuracy
        )
      );

      CREATE INDEX IF NOT EXISTS idx_usage_rollups_lookup
        ON usage_rollups(granularity, bucket_ms);

      CREATE TABLE IF NOT EXISTS usage_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_sync_state (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'node',
        is_local INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT,
        platform TEXT,
        last_cursor INTEGER NOT NULL DEFAULT 0,
        node_epoch TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_seen_at TEXT,
        last_sync_duration_ms REAL,
        calls_synced_total INTEGER NOT NULL DEFAULT 0,
        files_tracked INTEGER NOT NULL DEFAULT 0,
        runtimes_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT,
        last_error_code TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
      );
    `);

    const callCols = this.db.prepare('PRAGMA table_info(usage_calls)').all() as Array<{
      name: string;
    }>;
    if (!callCols.some((c) => c.name === 'sync_seq')) {
      this.db.exec('ALTER TABLE usage_calls ADD COLUMN sync_seq INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_usage_calls_sync_seq ON usage_calls(sync_seq)');
    this.ensureSyncMetadata();
    this.upsertRollupStmt = this.db.prepare(
      `INSERT INTO usage_rollups (
        granularity, bucket_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
        project_key, is_subagent, accuracy,
        call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, reasoning_tokens, reasoning_known_calls, cache_write_1h_known_calls, total_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (
        granularity, bucket_ms, runtime, channel_id, canonical_model, device_id, project_key, is_subagent, accuracy
      ) DO UPDATE SET
        channel_kind = excluded.channel_kind,
        call_count = MAX(0, usage_rollups.call_count + excluded.call_count),
        input_tokens = MAX(0, usage_rollups.input_tokens + excluded.input_tokens),
        output_tokens = MAX(0, usage_rollups.output_tokens + excluded.output_tokens),
        cache_read_tokens = MAX(0, usage_rollups.cache_read_tokens + excluded.cache_read_tokens),
        cache_write_tokens = MAX(0, usage_rollups.cache_write_tokens + excluded.cache_write_tokens),
        cache_write_1h_tokens = MAX(0, usage_rollups.cache_write_1h_tokens + excluded.cache_write_1h_tokens),
        reasoning_tokens = MAX(0, usage_rollups.reasoning_tokens + excluded.reasoning_tokens),
        reasoning_known_calls = MAX(0, usage_rollups.reasoning_known_calls + excluded.reasoning_known_calls),
        cache_write_1h_known_calls = MAX(0, usage_rollups.cache_write_1h_known_calls + excluded.cache_write_1h_known_calls),
        total_tokens = MAX(0, usage_rollups.total_tokens + excluded.total_tokens)`,
    );
    for (const suffix of ['', '-wal', '-shm']) {
      const target = this.file + suffix;
      if (existsSync(target)) {
        try {
          chmodSync(target, 0o600);
        } catch {
          /* ignore */
        }
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO usage_meta(key, value) VALUES(?, ?)').run(key, value);
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM usage_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  private ensureSyncMetadata() {
    const existingEpoch = this.getMeta('node_epoch');
    if (!existingEpoch) {
      this.setMeta('node_epoch', randomUUID());
    }
    const unsequenced = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM usage_calls WHERE sync_seq <= 0')
      .get() as { cnt: number };
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(sync_seq), 0) AS max_seq FROM usage_calls')
      .get() as { max_seq: number };
    const storedSeq = Number(this.getMeta('next_sync_seq') ?? '0');
    let nextSeq = Math.max(Number.isFinite(storedSeq) ? storedSeq : 0, maxRow?.max_seq ?? 0);

    if (unsequenced.cnt > 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const rows = this.db
          .prepare(
            'SELECT call_key FROM usage_calls WHERE sync_seq <= 0 ORDER BY ts_ms ASC, rowid ASC',
          )
          .all() as Array<{ call_key: string }>;
        const assign = this.db.prepare('UPDATE usage_calls SET sync_seq = ? WHERE call_key = ?');
        for (const r of rows) {
          nextSeq += 1;
          assign.run(nextSeq, r.call_key);
        }
        this.setMeta('next_sync_seq', String(nextSeq));
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    } else if (
      nextSeq > (Number.isFinite(storedSeq) ? storedSeq : 0) ||
      !this.getMeta('next_sync_seq')
    ) {
      this.setMeta('next_sync_seq', String(nextSeq));
    }
  }

  getEpoch(): string {
    const existing = this.getMeta('node_epoch');
    if (existing) return existing;
    const fresh = randomUUID();
    this.setMeta('node_epoch', fresh);
    return fresh;
  }

  bumpEpoch(): string {
    const fresh = randomUUID();
    this.setMeta('node_epoch', fresh);
    return fresh;
  }

  getLatestSyncSeq(): number {
    const stored = Number(this.getMeta('next_sync_seq') ?? '0');
    const row = this.db
      .prepare('SELECT COALESCE(MAX(sync_seq), 0) AS max_seq FROM usage_calls')
      .get() as { max_seq: number };
    return Math.max(Number.isFinite(stored) ? stored : 0, row?.max_seq ?? 0);
  }

  getNodeStatusSnapshot(): {
    epoch: string;
    latestCursor: number;
    totalCalls: number;
    filesTracked: number;
    runtimesScanned: string[];
    lastScanAt: string | null;
    oldestTsMs: number | null;
    newestTsMs: number | null;
  } {
    const agg = this.db
      .prepare(
        'SELECT COUNT(*) AS cnt, MIN(ts_ms) AS min_ts, MAX(ts_ms) AS max_ts FROM usage_calls',
      )
      .get() as { cnt: number; min_ts: number | null; max_ts: number | null };
    const wmRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM scan_watermarks').get() as {
      cnt: number;
    };
    const rtRows = this.db
      .prepare(
        `SELECT DISTINCT runtime FROM scan_watermarks
         UNION
         SELECT DISTINCT runtime FROM usage_calls`,
      )
      .all() as Array<{ runtime: string }>;
    return {
      epoch: this.getEpoch(),
      latestCursor: this.getLatestSyncSeq(),
      totalCalls: nonNegativeInt(agg?.cnt),
      filesTracked: nonNegativeInt(wmRow?.cnt),
      runtimesScanned: rtRows.map((r) => r.runtime).sort(),
      lastScanAt: this.getMeta('last_scan_at'),
      oldestTsMs: agg?.min_ts ?? null,
      newestTsMs: agg?.max_ts ?? null,
    };
  }

  /**
   * Read sanitized incremental call deltas ordered by monotonic `sync_seq`.
   * Strictly omits `source_file` and enforces both item count and byte-size page caps.
   */
  queryDelta(
    opts: {
      sinceCursor?: number;
      sinceTimestamp?: number;
      limit?: number;
      maxBytes?: number;
    } = {},
  ): {
    epoch: string;
    calls: UsageDeltaCallItem[];
    nextCursor: number;
    latestCursor: number;
    hasMore: boolean;
    truncatedPage: boolean;
  } {
    const sinceCursor = nonNegativeInt(opts.sinceCursor ?? 0);
    const hasSinceTs =
      typeof opts.sinceTimestamp === 'number' &&
      Number.isFinite(opts.sinceTimestamp) &&
      opts.sinceTimestamp > 0;
    const sinceTs = hasSinceTs ? Math.floor(opts.sinceTimestamp!) : 0;
    const limit = Math.max(
      1,
      Math.min(usageLimits.maxDeltaLimit, Math.floor(opts.limit ?? usageLimits.defaultDeltaLimit)),
    );
    const maxBytes = Math.max(
      4096,
      Math.min(
        usageLimits.maxDeltaMaxBytes,
        Math.floor(opts.maxBytes ?? usageLimits.defaultDeltaMaxBytes),
      ),
    );

    const clauses = ['sync_seq > ?'];
    const params: SQLInputValue[] = [sinceCursor];
    if (hasSinceTs) {
      clauses.push('ts_ms >= ?');
      params.push(sinceTs);
    }

    const rows = this.db
      .prepare(
        `SELECT sync_seq, call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
                raw_model, canonical_model, session_id, parent_session_id, project_key,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_kind
         FROM usage_calls
         WHERE ${clauses.join(' AND ')}
         ORDER BY sync_seq ASC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as Array<{
      sync_seq: number;
      call_key: string;
      ts_ms: number;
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
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      cache_write_1h_tokens: number | null;
      reasoning_tokens: number | null;
      total_tokens: number;
      accuracy: string;
      source_kind: string;
    }>;

    const sqlHasMore = rows.length > limit;
    const candidates = sqlHasMore ? rows.slice(0, limit) : rows;
    const calls: UsageDeltaCallItem[] = [];
    let accumulatedBytes = 256; // envelope overhead
    let truncatedPage = false;

    for (const r of candidates) {
      const item: UsageDeltaCallItem = {
        syncSeq: r.sync_seq,
        callKey: r.call_key,
        tsMs: r.ts_ms,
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
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
        cacheWrite1hTokens: r.cache_write_1h_tokens,
        reasoningTokens: r.reasoning_tokens,
        totalTokens: r.total_tokens,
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
      epoch: this.getEpoch(),
      calls,
      nextCursor,
      latestCursor: this.getLatestSyncSeq(),
      hasMore: sqlHasMore || truncatedPage,
      truncatedPage,
    };
  }

  upsertDeviceSyncState(state: StoredDeviceSyncState) {
    this.db
      .prepare(
        `INSERT INTO device_sync_state (
          device_id, device_name, role, is_local, owner_id, platform,
          last_cursor, node_epoch, last_sync_at, last_success_at, last_seen_at,
          last_sync_duration_ms, calls_synced_total, files_tracked, runtimes_json,
          last_error, last_error_code, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          device_name = excluded.device_name,
          role = excluded.role,
          is_local = excluded.is_local,
          owner_id = excluded.owner_id,
          platform = excluded.platform,
          last_cursor = excluded.last_cursor,
          node_epoch = excluded.node_epoch,
          last_sync_at = excluded.last_sync_at,
          last_success_at = COALESCE(excluded.last_success_at, device_sync_state.last_success_at),
          last_seen_at = COALESCE(excluded.last_seen_at, device_sync_state.last_seen_at),
          last_sync_duration_ms = excluded.last_sync_duration_ms,
          calls_synced_total = excluded.calls_synced_total,
          files_tracked = excluded.files_tracked,
          runtimes_json = excluded.runtimes_json,
          last_error = excluded.last_error,
          last_error_code = excluded.last_error_code,
          status = excluded.status`,
      )
      .run(
        state.deviceId,
        state.deviceName,
        state.role,
        state.isLocal ? 1 : 0,
        state.ownerId,
        state.platform,
        nonNegativeInt(state.lastCursor),
        state.nodeEpoch,
        state.lastSyncAt,
        state.lastSuccessAt,
        state.lastSeenAt,
        state.lastSyncDurationMs,
        nonNegativeInt(state.callsSyncedTotal),
        nonNegativeInt(state.filesTracked),
        JSON.stringify([...new Set(state.runtimesScanned)].sort()),
        state.lastError,
        state.lastErrorCode,
        state.status,
      );
  }

  private mapDeviceSyncRow(row: {
    device_id: string;
    device_name: string;
    role: string;
    is_local: number;
    owner_id: string | null;
    platform: string | null;
    last_cursor: number;
    node_epoch: string | null;
    last_sync_at: string | null;
    last_success_at: string | null;
    last_seen_at: string | null;
    last_sync_duration_ms: number | null;
    calls_synced_total: number;
    files_tracked: number;
    runtimes_json: string;
    last_error: string | null;
    last_error_code: string | null;
    status: string;
  }): StoredDeviceSyncState {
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
      isLocal: row.is_local === 1,
      ownerId: row.owner_id,
      platform: row.platform,
      lastCursor: nonNegativeInt(row.last_cursor),
      nodeEpoch: row.node_epoch,
      lastSyncAt: row.last_sync_at,
      lastSuccessAt: row.last_success_at,
      lastSeenAt: row.last_seen_at,
      lastSyncDurationMs: row.last_sync_duration_ms,
      callsSyncedTotal: nonNegativeInt(row.calls_synced_total),
      filesTracked: nonNegativeInt(row.files_tracked),
      runtimesScanned,
      lastError: row.last_error,
      lastErrorCode: row.last_error_code,
      status: row.status as UsageDeviceSyncStatus,
    };
  }

  getDeviceSyncState(deviceId: string): StoredDeviceSyncState | undefined {
    const row = this.db
      .prepare('SELECT * FROM device_sync_state WHERE device_id = ?')
      .get(deviceId) as Parameters<UsageStore['mapDeviceSyncRow']>[0] | undefined;
    return row ? this.mapDeviceSyncRow(row) : undefined;
  }

  listDeviceSyncStates(): StoredDeviceSyncState[] {
    const rows = this.db
      .prepare('SELECT * FROM device_sync_state ORDER BY is_local DESC, device_name ASC')
      .all() as Array<Parameters<UsageStore['mapDeviceSyncRow']>[0]>;
    return rows.map((r) => this.mapDeviceSyncRow(r));
  }

  listHistoricalDeviceIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT device_id FROM usage_rollups WHERE granularity = 'day'
         UNION
         SELECT DISTINCT device_id FROM usage_calls
         UNION
         SELECT device_id FROM device_sync_state`,
      )
      .all() as Array<{ device_id: string }>;
    return rows.map((r) => r.device_id).filter(Boolean);
  }

  queryDevice30dTotals(
    opts: { visibleSessionIds?: readonly string[]; nowMs?: number } = {},
  ): Map<string, { totalTokens: number; callCount: number }> {
    const nowMs = opts.nowMs ?? Date.now();
    const since30d = nowMs - 30 * DAY_MS;
    const out = new Map<string, { totalTokens: number; callCount: number }>();

    if (opts.visibleSessionIds !== undefined) {
      if (opts.visibleSessionIds.length === 0) return out;
      const where = this.buildCallsWhere({}, since30d, nowMs, opts.visibleSessionIds);
      const rows = this.db
        .prepare(
          `SELECT device_id, COALESCE(SUM(total_tokens), 0) AS total_tokens, COUNT(*) AS calls
           FROM usage_calls WHERE ${where.sql} GROUP BY device_id`,
        )
        .all(...where.params) as Array<{
        device_id: string;
        total_tokens: number;
        calls: number;
      }>;
      for (const r of rows) {
        out.set(r.device_id, {
          totalTokens: nonNegativeInt(r.total_tokens),
          callCount: nonNegativeInt(r.calls),
        });
      }
      return out;
    }

    const rows = this.db
      .prepare(
        `SELECT device_id, COALESCE(SUM(total_tokens), 0) AS total_tokens, COALESCE(SUM(call_count), 0) AS calls
         FROM usage_rollups WHERE granularity = 'day' AND bucket_ms >= ? GROUP BY device_id`,
      )
      .all(floorDay(since30d)) as Array<{
      device_id: string;
      total_tokens: number;
      calls: number;
    }>;
    for (const r of rows) {
      out.set(r.device_id, {
        totalTokens: nonNegativeInt(r.total_tokens),
        callCount: nonNegativeInt(r.calls),
      });
    }
    return out;
  }

  getWatermark(filePath: string): ScanWatermark | undefined {
    const row = this.db
      .prepare(
        `SELECT file_path, runtime, root_dir, inode, byte_offset, file_size, mtime_ms, parser_state_json, updated_at
         FROM scan_watermarks WHERE file_path = ?`,
      )
      .get(filePath) as
      | {
          file_path: string;
          runtime: string;
          root_dir: string;
          inode: string;
          byte_offset: number;
          file_size: number;
          mtime_ms: number;
          parser_state_json: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      filePath: row.file_path,
      runtime: row.runtime,
      rootDir: row.root_dir,
      inode: row.inode,
      byteOffset: row.byte_offset,
      fileSize: row.file_size,
      mtimeMs: row.mtime_ms,
      parserStateJson: row.parser_state_json,
      updatedAt: row.updated_at,
    };
  }

  saveWatermark(wm: ScanWatermark) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO scan_watermarks (
          file_path, runtime, root_dir, inode, byte_offset, file_size, mtime_ms, parser_state_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        wm.filePath,
        wm.runtime,
        wm.rootDir,
        wm.inode,
        wm.byteOffset,
        wm.fileSize,
        wm.mtimeMs,
        wm.parserStateJson,
        wm.updatedAt,
      );
  }

  resetAllWatermarks() {
    this.db.exec('DELETE FROM scan_watermarks');
  }

  private applyRollupDelta(
    granularity: 'hour' | 'day',
    bucketMs: number,
    dims: {
      runtime: string;
      channelId: string;
      channelKind: string;
      canonicalModel: string;
      deviceId: string;
      projectKey: string;
      isSubagent: number;
      accuracy: string;
    },
    delta: {
      callCount: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      cacheWrite1hTokens: number;
      reasoningTokens: number;
      reasoningKnownCalls: number;
      cacheWrite1hKnownCalls: number;
      totalTokens: number;
    },
  ) {
    this.upsertRollupStmt.run(
      granularity,
      bucketMs,
      dims.runtime,
      dims.channelId,
      dims.channelKind,
      dims.canonicalModel,
      dims.deviceId,
      dims.projectKey,
      dims.isSubagent,
      dims.accuracy,
      delta.callCount,
      delta.inputTokens,
      delta.outputTokens,
      delta.cacheReadTokens,
      delta.cacheWriteTokens,
      delta.cacheWrite1hTokens,
      delta.reasoningTokens,
      delta.reasoningKnownCalls,
      delta.cacheWrite1hKnownCalls,
      delta.totalTokens,
    );
  }

  private applyCallToRollups(
    tsMs: number,
    dims: {
      runtime: string;
      channelId: string;
      channelKind: string;
      canonicalModel: string;
      deviceId: string;
      projectKey: string;
      isSubagent: number;
      accuracy: string;
    },
    delta: {
      callCount: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      cacheWrite1hTokens: number;
      reasoningTokens: number;
      reasoningKnownCalls: number;
      cacheWrite1hKnownCalls: number;
      totalTokens: number;
    },
  ) {
    this.applyRollupDelta('hour', floorHour(tsMs), dims, delta);
    this.applyRollupDelta('day', floorDay(tsMs), dims, delta);
  }

  /**
   * Delete all calls originating from `sourceFile` (optional filter on `sourceKind`),
   * reversing their rollup contributions cleanly inside a single transaction.
   */
  deleteCallsBySourceFile(sourceFile: string, sourceKind?: string): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = (
        sourceKind
          ? this.db
              .prepare(
                `SELECT ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                        project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                        cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                        reasoning_tokens, total_tokens
                 FROM usage_calls WHERE source_file = ? AND source_kind = ?`,
              )
              .all(sourceFile, sourceKind)
          : this.db
              .prepare(
                `SELECT ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                        project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                        cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                        reasoning_tokens, total_tokens
                 FROM usage_calls WHERE source_file = ?`,
              )
              .all(sourceFile)
      ) as Array<{
        ts_ms: number;
        runtime: string;
        channel_id: string;
        channel_kind: string;
        canonical_model: string;
        device_id: string;
        project_key: string;
        parent_session_id: string | null;
        accuracy: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number | null;
        reasoning_tokens: number | null;
        total_tokens: number;
      }>;

      for (const row of rows) {
        this.applyCallToRollups(
          row.ts_ms,
          {
            runtime: row.runtime,
            channelId: row.channel_id,
            channelKind: row.channel_kind,
            canonicalModel: row.canonical_model,
            deviceId: row.device_id,
            projectKey: row.project_key,
            isSubagent: row.parent_session_id ? 1 : 0,
            accuracy: row.accuracy,
          },
          {
            callCount: -1,
            inputTokens: -row.input_tokens,
            outputTokens: -row.output_tokens,
            cacheReadTokens: -row.cache_read_tokens,
            cacheWriteTokens: -row.cache_write_tokens,
            cacheWrite1hTokens: -(row.cache_write_1h_tokens ?? 0),
            reasoningTokens: -(row.reasoning_tokens ?? 0),
            reasoningKnownCalls: row.reasoning_tokens !== null ? -1 : 0,
            cacheWrite1hKnownCalls: row.cache_write_1h_tokens !== null ? -1 : 0,
            totalTokens: -row.total_tokens,
          },
        );
      }

      if (sourceKind) {
        this.db
          .prepare('DELETE FROM usage_calls WHERE source_file = ? AND source_kind = ?')
          .run(sourceFile, sourceKind);
      } else {
        this.db.prepare('DELETE FROM usage_calls WHERE source_file = ?').run(sourceFile);
      }
      this.db.exec('DELETE FROM usage_rollups WHERE call_count <= 0 AND total_tokens <= 0');
      if (rows.length > 0) {
        this.db
          .prepare('INSERT OR REPLACE INTO usage_meta(key, value) VALUES(?, ?)')
          .run('node_epoch', randomUUID());
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Remove stale calls for a remote device that were not seen in a full-epoch re-sync,
   * reversing their rollup contributions atomically inside a single transaction.
   */
  pruneDeviceCallsExcept(deviceId: string, keepCallKeys: ReadonlySet<string>): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare(
          `SELECT call_key, ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                  project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                  reasoning_tokens, total_tokens
           FROM usage_calls WHERE device_id = ?`,
        )
        .all(deviceId) as Array<{
        call_key: string;
        ts_ms: number;
        runtime: string;
        channel_id: string;
        channel_kind: string;
        canonical_model: string;
        device_id: string;
        project_key: string;
        parent_session_id: string | null;
        accuracy: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number | null;
        reasoning_tokens: number | null;
        total_tokens: number;
      }>;

      const delStmt = this.db.prepare('DELETE FROM usage_calls WHERE call_key = ?');
      let removed = 0;
      for (const row of rows) {
        if (keepCallKeys.has(row.call_key)) continue;
        this.applyCallToRollups(
          row.ts_ms,
          {
            runtime: row.runtime,
            channelId: row.channel_id,
            channelKind: row.channel_kind,
            canonicalModel: row.canonical_model,
            deviceId: row.device_id,
            projectKey: row.project_key,
            isSubagent: row.parent_session_id ? 1 : 0,
            accuracy: row.accuracy,
          },
          {
            callCount: -1,
            inputTokens: -row.input_tokens,
            outputTokens: -row.output_tokens,
            cacheReadTokens: -row.cache_read_tokens,
            cacheWriteTokens: -row.cache_write_tokens,
            cacheWrite1hTokens: -(row.cache_write_1h_tokens ?? 0),
            reasoningTokens: -(row.reasoning_tokens ?? 0),
            reasoningKnownCalls: row.reasoning_tokens !== null ? -1 : 0,
            cacheWrite1hKnownCalls: row.cache_write_1h_tokens !== null ? -1 : 0,
            totalTokens: -row.total_tokens,
          },
        );
        delStmt.run(row.call_key);
        removed++;
      }

      if (removed > 0) {
        this.db.exec('DELETE FROM usage_rollups WHERE call_count <= 0 AND total_tokens <= 0');
      }
      this.db.exec('COMMIT');
      return removed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteCallsByDevice(deviceId: string): number {
    return this.pruneDeviceCallsExcept(deviceId, new Set());
  }

  /**
   * Atomically upsert a batch of calls into `usage_calls` and maintain `usage_rollups` in lockstep.
   * For duplicate `call_key` (e.g. Claude multi-line split writes for the same `message.id`),
   * takes field-wise MAX so tokens are never double-counted and incremental growth is captured accurately.
   */
  upsertCalls(records: readonly UsageCallRecord[]): number {
    if (records.length === 0) return 0;
    const selectExisting = this.db.prepare('SELECT * FROM usage_calls WHERE call_key = ?');
    const insertCall = this.db.prepare(
      `INSERT INTO usage_calls (
        call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
        raw_model, canonical_model, device_id, session_id, parent_session_id, project_key,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_file, source_kind,
        sync_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateCall = this.db.prepare(
      `UPDATE usage_calls SET
        channel_id = ?, channel_kind = ?, wire_api = ?, endpoint_host = ?,
        raw_model = ?, canonical_model = ?, parent_session_id = ?, project_key = ?,
        input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
        cache_write_1h_tokens = ?, reasoning_tokens = ?, total_tokens = ?, sync_seq = ?
      WHERE call_key = ?`,
    );

    let changed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const storedSeqRow = this.db
        .prepare("SELECT value FROM usage_meta WHERE key = 'next_sync_seq'")
        .get() as { value: string } | undefined;
      let nextSeq = Number(storedSeqRow?.value ?? '0');
      if (!Number.isFinite(nextSeq) || nextSeq < 0) nextSeq = 0;

      for (const rec of records) {
        const input = nonNegativeInt(rec.inputTokens);
        const output = nonNegativeInt(rec.outputTokens);
        const cacheRead = nonNegativeInt(rec.cacheReadTokens);
        const cacheWrite = nonNegativeInt(rec.cacheWriteTokens);
        const cacheWrite1h =
          rec.cacheWrite1hTokens !== null && rec.cacheWrite1hTokens !== undefined
            ? nonNegativeInt(rec.cacheWrite1hTokens)
            : null;
        const reasoning =
          rec.reasoningTokens !== null && rec.reasoningTokens !== undefined
            ? nonNegativeInt(rec.reasoningTokens)
            : null;
        const total = input + output + cacheRead + cacheWrite;
        const parentSessionId = rec.parentSessionId ?? null;
        const isSubagent = parentSessionId ? 1 : 0;

        const existing = selectExisting.get(rec.callKey) as ExistingCallRow | undefined;
        if (!existing) {
          nextSeq += 1;
          insertCall.run(
            rec.callKey,
            rec.tsMs,
            rec.runtime,
            rec.channelId,
            rec.channelKind,
            rec.wireApi ?? null,
            rec.endpointHost ?? null,
            rec.rawModel,
            rec.canonicalModel,
            rec.deviceId,
            rec.sessionId,
            parentSessionId,
            rec.projectKey,
            input,
            output,
            cacheRead,
            cacheWrite,
            cacheWrite1h,
            reasoning,
            total,
            rec.accuracy,
            rec.sourceFile ?? null,
            rec.sourceKind,
            nextSeq,
          );
          this.applyCallToRollups(
            rec.tsMs,
            {
              runtime: rec.runtime,
              channelId: rec.channelId,
              channelKind: rec.channelKind,
              canonicalModel: rec.canonicalModel,
              deviceId: rec.deviceId,
              projectKey: rec.projectKey,
              isSubagent,
              accuracy: rec.accuracy,
            },
            {
              callCount: 1,
              inputTokens: input,
              outputTokens: output,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
              cacheWrite1hTokens: cacheWrite1h ?? 0,
              reasoningTokens: reasoning ?? 0,
              reasoningKnownCalls: reasoning !== null ? 1 : 0,
              cacheWrite1hKnownCalls: cacheWrite1h !== null ? 1 : 0,
              totalTokens: total,
            },
          );
          changed++;
          continue;
        }

        const nextInput = Math.max(existing.input_tokens, input);
        const nextOutput = Math.max(existing.output_tokens, output);
        const nextCacheRead = Math.max(existing.cache_read_tokens, cacheRead);
        const nextCacheWrite = Math.max(existing.cache_write_tokens, cacheWrite);
        const nextCacheWrite1h = maxNullable(existing.cache_write_1h_tokens, cacheWrite1h);
        const nextReasoning = maxNullable(existing.reasoning_tokens, reasoning);
        const nextTotal = nextInput + nextOutput + nextCacheRead + nextCacheWrite;

        const nextRawModel =
          existing.raw_model === 'unknown' && rec.rawModel !== 'unknown'
            ? rec.rawModel
            : existing.raw_model;
        const nextCanonicalModel =
          existing.canonical_model === 'unknown' && rec.canonicalModel !== 'unknown'
            ? rec.canonicalModel
            : existing.canonical_model;
        const nextParent = existing.parent_session_id ?? parentSessionId;
        const nextProject =
          existing.project_key === 'unknown' && rec.projectKey !== 'unknown'
            ? rec.projectKey
            : existing.project_key;
        const nextChannelId =
          existing.channel_id === 'native' && rec.channelId !== 'native'
            ? rec.channelId
            : existing.channel_id;
        const nextChannelKind =
          nextChannelId === rec.channelId ? rec.channelKind : existing.channel_kind;
        const nextWireApi = existing.wire_api ?? rec.wireApi ?? null;
        const nextEndpointHost = existing.endpoint_host ?? rec.endpointHost ?? null;

        const dimsChanged =
          nextChannelId !== existing.channel_id ||
          nextCanonicalModel !== existing.canonical_model ||
          nextProject !== existing.project_key ||
          Boolean(nextParent) !== Boolean(existing.parent_session_id);
        const metricsChanged =
          nextInput !== existing.input_tokens ||
          nextOutput !== existing.output_tokens ||
          nextCacheRead !== existing.cache_read_tokens ||
          nextCacheWrite !== existing.cache_write_tokens ||
          nextCacheWrite1h !== existing.cache_write_1h_tokens ||
          nextReasoning !== existing.reasoning_tokens;

        if (!dimsChanged && !metricsChanged) continue;

        nextSeq += 1;
        updateCall.run(
          nextChannelId,
          nextChannelKind,
          nextWireApi,
          nextEndpointHost,
          nextRawModel,
          nextCanonicalModel,
          nextParent,
          nextProject,
          nextInput,
          nextOutput,
          nextCacheRead,
          nextCacheWrite,
          nextCacheWrite1h,
          nextReasoning,
          nextTotal,
          nextSeq,
          rec.callKey,
        );

        if (dimsChanged) {
          this.applyCallToRollups(
            existing.ts_ms,
            {
              runtime: existing.runtime,
              channelId: existing.channel_id,
              channelKind: existing.channel_kind,
              canonicalModel: existing.canonical_model,
              deviceId: existing.device_id,
              projectKey: existing.project_key,
              isSubagent: existing.parent_session_id ? 1 : 0,
              accuracy: existing.accuracy,
            },
            {
              callCount: -1,
              inputTokens: -existing.input_tokens,
              outputTokens: -existing.output_tokens,
              cacheReadTokens: -existing.cache_read_tokens,
              cacheWriteTokens: -existing.cache_write_tokens,
              cacheWrite1hTokens: -(existing.cache_write_1h_tokens ?? 0),
              reasoningTokens: -(existing.reasoning_tokens ?? 0),
              reasoningKnownCalls: existing.reasoning_tokens !== null ? -1 : 0,
              cacheWrite1hKnownCalls: existing.cache_write_1h_tokens !== null ? -1 : 0,
              totalTokens: -existing.total_tokens,
            },
          );
          this.applyCallToRollups(
            existing.ts_ms,
            {
              runtime: existing.runtime,
              channelId: nextChannelId,
              channelKind: nextChannelKind,
              canonicalModel: nextCanonicalModel,
              deviceId: existing.device_id,
              projectKey: nextProject,
              isSubagent: nextParent ? 1 : 0,
              accuracy: existing.accuracy,
            },
            {
              callCount: 1,
              inputTokens: nextInput,
              outputTokens: nextOutput,
              cacheReadTokens: nextCacheRead,
              cacheWriteTokens: nextCacheWrite,
              cacheWrite1hTokens: nextCacheWrite1h ?? 0,
              reasoningTokens: nextReasoning ?? 0,
              reasoningKnownCalls: nextReasoning !== null ? 1 : 0,
              cacheWrite1hKnownCalls: nextCacheWrite1h !== null ? 1 : 0,
              totalTokens: nextTotal,
            },
          );
        } else {
          this.applyCallToRollups(
            existing.ts_ms,
            {
              runtime: existing.runtime,
              channelId: existing.channel_id,
              channelKind: existing.channel_kind,
              canonicalModel: existing.canonical_model,
              deviceId: existing.device_id,
              projectKey: existing.project_key,
              isSubagent: existing.parent_session_id ? 1 : 0,
              accuracy: existing.accuracy,
            },
            {
              callCount: 0,
              inputTokens: nextInput - existing.input_tokens,
              outputTokens: nextOutput - existing.output_tokens,
              cacheReadTokens: nextCacheRead - existing.cache_read_tokens,
              cacheWriteTokens: nextCacheWrite - existing.cache_write_tokens,
              cacheWrite1hTokens: (nextCacheWrite1h ?? 0) - (existing.cache_write_1h_tokens ?? 0),
              reasoningTokens: (nextReasoning ?? 0) - (existing.reasoning_tokens ?? 0),
              reasoningKnownCalls:
                (nextReasoning !== null ? 1 : 0) - (existing.reasoning_tokens !== null ? 1 : 0),
              cacheWrite1hKnownCalls:
                (nextCacheWrite1h !== null ? 1 : 0) -
                (existing.cache_write_1h_tokens !== null ? 1 : 0),
              totalTokens: nextTotal - existing.total_tokens,
            },
          );
        }
        changed++;
      }
      if (changed > 0) {
        this.db
          .prepare('INSERT OR REPLACE INTO usage_meta(key, value) VALUES(?, ?)')
          .run('next_sync_seq', String(nextSeq));
      }
      this.db.exec('COMMIT');
      return changed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Prune hot detail calls (> hotRetentionDays) and aged rollup buckets while preserving 371d+ daily rollups. */
  pruneRetention(
    nowMs = Date.now(),
    opts: {
      hotRetentionDays?: number;
      hourRollupRetentionDays?: number;
      dayRollupRetentionDays?: number;
    } = {},
  ): { prunedCalls: number; prunedHourRollups: number; prunedDayRollups: number } {
    const hotCutoff =
      nowMs - (opts.hotRetentionDays ?? usageLimits.defaultHotRetentionDays) * DAY_MS;
    const hourCutoff =
      nowMs - (opts.hourRollupRetentionDays ?? usageLimits.defaultHourRollupDays) * DAY_MS;
    const dayCutoff =
      nowMs - (opts.dayRollupRetentionDays ?? usageLimits.defaultDayRollupDays) * DAY_MS;

    const r1 = this.db.prepare('DELETE FROM usage_calls WHERE ts_ms < ?').run(hotCutoff);
    const r2 = this.db
      .prepare("DELETE FROM usage_rollups WHERE granularity = 'hour' AND bucket_ms < ?")
      .run(hourCutoff);
    const r3 = this.db
      .prepare("DELETE FROM usage_rollups WHERE granularity = 'day' AND bucket_ms < ?")
      .run(dayCutoff);
    return {
      prunedCalls: Number(r1.changes),
      prunedHourRollups: Number(r2.changes),
      prunedDayRollups: Number(r3.changes),
    };
  }

  /** Build WHERE clause for `usage_calls` with optional strict multi-tenant session whitelist. */
  private buildCallsWhere(
    filter: UsageFilterParams,
    sinceMs: number,
    untilMs: number,
    visibleSessionIds?: readonly string[],
  ): { sql: string; params: SQLInputValue[]; empty: boolean } {
    if (visibleSessionIds !== undefined && visibleSessionIds.length === 0) {
      return { sql: '1 = 0', params: [], empty: true };
    }
    const clauses: string[] = ['ts_ms >= ?', 'ts_ms <= ?'];
    const params: SQLInputValue[] = [sinceMs, untilMs];

    if (visibleSessionIds !== undefined) {
      const placeholders = visibleSessionIds.map(() => '?').join(',');
      clauses.push(`(session_id IN (${placeholders}) OR parent_session_id IN (${placeholders}))`);
      params.push(...visibleSessionIds, ...visibleSessionIds);
    }
    if (filter.channel) {
      clauses.push('channel_id = ?');
      params.push(filter.channel);
    }
    if (filter.runtime) {
      clauses.push('runtime = ?');
      params.push(filter.runtime);
    }
    if (filter.model) {
      clauses.push('(canonical_model = ? OR raw_model = ?)');
      params.push(filter.model, filter.model);
    }
    if (filter.device) {
      clauses.push('device_id = ?');
      params.push(filter.device);
    }
    if (filter.project) {
      clauses.push('project_key = ?');
      params.push(filter.project);
    }
    if (filter.sessionId) {
      if (filter.includeSubagents === false) {
        clauses.push('session_id = ?');
        params.push(filter.sessionId);
      } else {
        clauses.push('(session_id = ? OR parent_session_id = ?)');
        params.push(filter.sessionId, filter.sessionId);
      }
    } else if (filter.includeSubagents === false) {
      clauses.push('parent_session_id IS NULL');
    }
    if (filter.accuracy && filter.accuracy !== 'all') {
      clauses.push('accuracy = ?');
      params.push(filter.accuracy);
    }
    return { sql: clauses.join(' AND '), params, empty: false };
  }

  /** Build WHERE clause for `usage_rollups` (admin-only fast aggregation path). */
  private buildRollupsWhere(
    granularity: 'hour' | 'day',
    filter: UsageFilterParams,
    sinceMs: number,
    untilMs: number,
  ): { sql: string; params: SQLInputValue[] } {
    const startBucket = granularity === 'hour' ? floorHour(sinceMs) : floorDay(sinceMs);
    const endBucket = granularity === 'hour' ? floorHour(untilMs) : floorDay(untilMs);
    const clauses: string[] = ['granularity = ?', 'bucket_ms >= ?', 'bucket_ms <= ?'];
    const params: SQLInputValue[] = [granularity, startBucket, endBucket];

    if (filter.channel) {
      clauses.push('channel_id = ?');
      params.push(filter.channel);
    }
    if (filter.runtime) {
      clauses.push('runtime = ?');
      params.push(filter.runtime);
    }
    if (filter.model) {
      clauses.push('canonical_model = ?');
      params.push(filter.model);
    }
    if (filter.device) {
      clauses.push('device_id = ?');
      params.push(filter.device);
    }
    if (filter.project) {
      clauses.push('project_key = ?');
      params.push(filter.project);
    }
    if (filter.includeSubagents === false) {
      clauses.push('is_subagent = 0');
    }
    if (filter.accuracy && filter.accuracy !== 'all') {
      clauses.push('accuracy = ?');
      params.push(filter.accuracy);
    }
    return { sql: clauses.join(' AND '), params };
  }

  private rollupGroupColumn(groupBy: Exclude<UsageGroupBy, 'session'>): string {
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

  private callsGroupColumn(groupBy: UsageGroupBy): string {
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

  private queryCoverage(opts: QueryScopeOptions = {}) {
    const visibleSessionIds = opts.visibleSessionIds;
    const lastScanAt = this.getMeta('last_scan_at');
    const devices = opts.devices;
    const deviceSummaryMeta =
      devices !== undefined
        ? {
            devicesTotal: devices.length,
            devicesOnline: devices.filter((d) => d.online).length,
            devicesCachedOffline: devices.filter((d) => !d.online && d.lastSyncedAt !== null)
              .length,
            lastFederatedSyncAt: opts.lastFederatedSyncAt ?? this.getMeta('last_federated_sync_at'),
          }
        : {};

    if (visibleSessionIds !== undefined) {
      if (visibleSessionIds.length === 0) {
        return {
          runtimesScanned: [] as string[],
          filesTracked: 0,
          lastScanAt,
          exactCalls: 0,
          estimatedCalls: 0,
          exactRatio: 1,
          ...deviceSummaryMeta,
        };
      }
      const placeholders = visibleSessionIds.map(() => '?').join(',');
      const runtimes = (
        this.db
          .prepare(
            `SELECT DISTINCT runtime FROM usage_calls
             WHERE session_id IN (${placeholders}) OR parent_session_id IN (${placeholders})`,
          )
          .all(...visibleSessionIds, ...visibleSessionIds) as Array<{ runtime: string }>
      ).map((r) => r.runtime);
      const counts = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN accuracy = 'exact' THEN 1 ELSE 0 END) AS exact_calls,
             SUM(CASE WHEN accuracy = 'estimated' THEN 1 ELSE 0 END) AS estimated_calls
           FROM usage_calls
           WHERE session_id IN (${placeholders}) OR parent_session_id IN (${placeholders})`,
        )
        .get(...visibleSessionIds, ...visibleSessionIds) as {
        exact_calls: number | null;
        estimated_calls: number | null;
      };
      const exactCalls = nonNegativeInt(counts?.exact_calls);
      const estimatedCalls = nonNegativeInt(counts?.estimated_calls);
      const total = exactCalls + estimatedCalls;
      return {
        runtimesScanned: runtimes.sort(),
        filesTracked: 0,
        lastScanAt,
        exactCalls,
        estimatedCalls,
        exactRatio: total > 0 ? Number((exactCalls / total).toFixed(4)) : 1,
        ...deviceSummaryMeta,
      };
    }

    const wmRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM scan_watermarks').get() as {
      cnt: number;
    };
    const remoteFiles = (devices ?? []).reduce(
      (acc, d) => acc + (!d.local ? nonNegativeInt(d.filesTracked) : 0),
      0,
    );
    const rtRows = this.db
      .prepare(
        `SELECT DISTINCT runtime FROM scan_watermarks
         UNION
         SELECT DISTINCT runtime FROM usage_rollups WHERE granularity = 'day'`,
      )
      .all() as Array<{ runtime: string }>;
    const runtimeSet = new Set(rtRows.map((r) => r.runtime));
    for (const d of devices ?? []) {
      for (const rt of d.runtimesScanned) runtimeSet.add(rt);
    }
    const accRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN accuracy = 'exact' THEN call_count ELSE 0 END) AS exact_calls,
           SUM(CASE WHEN accuracy = 'estimated' THEN call_count ELSE 0 END) AS estimated_calls
         FROM usage_rollups WHERE granularity = 'day'`,
      )
      .get() as { exact_calls: number | null; estimated_calls: number | null };
    const exactCalls = nonNegativeInt(accRow?.exact_calls);
    const estimatedCalls = nonNegativeInt(accRow?.estimated_calls);
    const total = exactCalls + estimatedCalls;
    return {
      runtimesScanned: [...runtimeSet].sort(),
      filesTracked: nonNegativeInt(wmRow?.cnt) + remoteFiles,
      lastScanAt,
      exactCalls,
      estimatedCalls,
      exactRatio: total > 0 ? Number((exactCalls / total).toFixed(4)) : 1,
      ...deviceSummaryMeta,
    };
  }

  private queryPace(
    filter: UsageFilterParams,
    tz: string,
    nowMs: number,
    visibleSessionIds?: readonly string[],
  ) {
    const todayStart = startOfLocalDayMs(nowMs, tz);
    const weekStart = todayStart - 7 * DAY_MS;
    const elapsedFrac = Math.max(0.05, Math.min(1, (nowMs - todayStart) / DAY_MS));

    let todayTokens = 0;
    let todayCalls = 0;
    let prev7dTokens = 0;

    if (visibleSessionIds !== undefined || filter.sessionId) {
      const todayWhere = this.buildCallsWhere(filter, todayStart, nowMs, visibleSessionIds);
      if (!todayWhere.empty) {
        const tRow = this.db
          .prepare(
            `SELECT COALESCE(SUM(total_tokens), 0) AS total, COUNT(*) AS cnt
             FROM usage_calls WHERE ${todayWhere.sql}`,
          )
          .get(...todayWhere.params) as { total: number; cnt: number };
        todayTokens = nonNegativeInt(tRow?.total);
        todayCalls = nonNegativeInt(tRow?.cnt);
      }
      const prevWhere = this.buildCallsWhere(filter, weekStart, todayStart - 1, visibleSessionIds);
      if (!prevWhere.empty) {
        const pRow = this.db
          .prepare(
            `SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_calls WHERE ${prevWhere.sql}`,
          )
          .get(...prevWhere.params) as { total: number };
        prev7dTokens = nonNegativeInt(pRow?.total);
      }
    } else {
      const todayRoll = this.buildRollupsWhere('hour', filter, todayStart, nowMs);
      const tRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(total_tokens), 0) AS total, COALESCE(SUM(call_count), 0) AS cnt
           FROM usage_rollups WHERE ${todayRoll.sql}`,
        )
        .get(...todayRoll.params) as { total: number; cnt: number };
      todayTokens = nonNegativeInt(tRow?.total);
      todayCalls = nonNegativeInt(tRow?.cnt);

      const prevRoll = this.buildRollupsWhere('day', filter, weekStart, todayStart - 1);
      const pRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_rollups WHERE ${prevRoll.sql}`,
        )
        .get(...prevRoll.params) as { total: number };
      prev7dTokens = nonNegativeInt(pRow?.total);
    }

    const avgDailyTokens = Math.round(prev7dTokens / 7);
    const projectedTodayTokens = Math.round(todayTokens / elapsedFrac);
    const paceRatio =
      avgDailyTokens > 0
        ? Number((todayTokens / avgDailyTokens).toFixed(2))
        : todayTokens > 0
          ? 1
          : 0;

    return {
      todayTokens,
      todayCalls,
      avgDailyTokens,
      paceRatio,
      projectedTodayTokens,
    };
  }

  private channelMetadata(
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

  private deviceGroupMetadata(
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

  querySummary(query: UsageSummaryQuery, opts: QueryScopeOptions = {}): UsageSummaryResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
    const groupBy: UsageGroupBy = query.groupBy ?? 'channel';
    const limit = Math.max(1, Math.min(usageLimits.maxLimit, query.limit ?? 50));
    const useRollups =
      opts.visibleSessionIds === undefined && !query.sessionId && groupBy !== 'session';

    let totals: UsageTokenMetrics = emptyMetrics();
    const groups: UsageSummaryGroup[] = [];

    if (useRollups) {
      const spanDays = (untilMs - sinceMs) / DAY_MS;
      const granularity: 'hour' | 'day' =
        spanDays <= 14 && sinceMs >= nowMs - usageLimits.defaultHourRollupDays * DAY_MS
          ? 'hour'
          : 'day';
      const where = this.buildRollupsWhere(granularity, query, sinceMs, untilMs);

      const totalRow = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
             COALESCE(SUM(cache_write_1h_known_calls), 0) AS cache_write_1h_known,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(reasoning_known_calls), 0) AS reasoning_known,
             COALESCE(SUM(call_count), 0) AS call_count,
             COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
           FROM usage_rollups WHERE ${where.sql}`,
        )
        .get(...where.params) as {
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        exact_tokens: number;
      };

      const sessWhere = this.buildCallsWhere(query, sinceMs, untilMs);
      const sessRow = this.db
        .prepare(`SELECT COUNT(DISTINCT session_id) AS cnt FROM usage_calls WHERE ${sessWhere.sql}`)
        .get(...sessWhere.params) as { cnt: number };

      totals = buildMetrics({
        inputTokens: totalRow.input_tokens,
        outputTokens: totalRow.output_tokens,
        cacheReadTokens: totalRow.cache_read_tokens,
        cacheWriteTokens: totalRow.cache_write_tokens,
        cacheWrite1hTokens:
          totalRow.cache_write_1h_known > 0 ? totalRow.cache_write_1h_tokens : null,
        reasoningTokens: totalRow.reasoning_known > 0 ? totalRow.reasoning_tokens : null,
        callCount: totalRow.call_count,
        sessionCount: sessRow?.cnt ?? 0,
        exactTokens: totalRow.exact_tokens,
      });

      const col = this.rollupGroupColumn(groupBy as Exclude<UsageGroupBy, 'session'>);
      const groupRows = this.db
        .prepare(
          `SELECT
             ${col} AS gkey,
             MAX(channel_kind) AS channel_kind,
             MAX(runtime) AS runtime,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
             COALESCE(SUM(cache_write_1h_known_calls), 0) AS cache_write_1h_known,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(reasoning_known_calls), 0) AS reasoning_known,
             COALESCE(SUM(call_count), 0) AS call_count,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
           FROM usage_rollups
           WHERE ${where.sql}
           GROUP BY ${col}
           ORDER BY total_tokens DESC, gkey ASC
           LIMIT ?`,
        )
        .all(...where.params, limit) as Array<{
        gkey: string;
        channel_kind: string;
        runtime: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        total_tokens: number;
        exact_tokens: number;
      }>;

      for (const row of groupRows) {
        const metrics = buildMetrics({
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          cacheWrite1hTokens: row.cache_write_1h_known > 0 ? row.cache_write_1h_tokens : null,
          reasoningTokens: row.reasoning_known > 0 ? row.reasoning_tokens : null,
          callCount: row.call_count,
          sessionCount: 0,
          exactTokens: row.exact_tokens,
        });
        const meta =
          groupBy === 'channel'
            ? this.channelMetadata(row.gkey, opts.providersById)
            : { label: row.gkey };
        const devMeta =
          groupBy === 'device' ? this.deviceGroupMetadata(row.gkey, opts.devicesById) : undefined;
        groups.push({
          key: row.gkey,
          label: devMeta ? devMeta.label : meta.label,
          ...(groupBy === 'channel' && { kind: row.channel_kind }),
          ...(meta.wireApi && { wireApi: meta.wireApi }),
          ...(meta.endpointHost && { endpointHost: meta.endpointHost }),
          ...(groupBy === 'model' && { runtime: row.runtime }),
          ...(devMeta && {
            ...(devMeta.online !== undefined && { online: devMeta.online }),
            ...(devMeta.local !== undefined && { local: devMeta.local }),
            ...(devMeta.syncStatus && { syncStatus: devMeta.syncStatus }),
            ...(devMeta.lastSyncedAt !== undefined && { lastSyncedAt: devMeta.lastSyncedAt }),
            ...(devMeta.lastSeenAt !== undefined && { lastSeenAt: devMeta.lastSeenAt }),
            ...(devMeta.syncError && { syncError: devMeta.syncError }),
          }),
          metrics,
          share:
            totals.totalTokens > 0
              ? Number((metrics.totalTokens / totals.totalTokens).toFixed(4))
              : 0,
        });
      }
    } else {
      const where = this.buildCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
      if (!where.empty) {
        const totalRow = this.db
          .prepare(
            `SELECT
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
               COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
               COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
               COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
               COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
               COUNT(reasoning_tokens) AS reasoning_known,
               COUNT(*) AS call_count,
               COUNT(DISTINCT session_id) AS session_count,
               COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
             FROM usage_calls WHERE ${where.sql}`,
          )
          .get(...where.params) as {
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          cache_write_1h_tokens: number;
          cache_write_1h_known: number;
          reasoning_tokens: number;
          reasoning_known: number;
          call_count: number;
          session_count: number;
          exact_tokens: number;
        };

        totals = buildMetrics({
          inputTokens: totalRow.input_tokens,
          outputTokens: totalRow.output_tokens,
          cacheReadTokens: totalRow.cache_read_tokens,
          cacheWriteTokens: totalRow.cache_write_tokens,
          cacheWrite1hTokens:
            totalRow.cache_write_1h_known > 0 ? totalRow.cache_write_1h_tokens : null,
          reasoningTokens: totalRow.reasoning_known > 0 ? totalRow.reasoning_tokens : null,
          callCount: totalRow.call_count,
          sessionCount: totalRow.session_count,
          exactTokens: totalRow.exact_tokens,
        });

        const col = this.callsGroupColumn(groupBy);
        const groupRows = this.db
          .prepare(
            `SELECT
               ${col} AS gkey,
               MAX(channel_kind) AS channel_kind,
               MAX(wire_api) AS wire_api,
               MAX(endpoint_host) AS endpoint_host,
               MAX(runtime) AS runtime,
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
               COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
               COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
               COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
               COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
               COUNT(reasoning_tokens) AS reasoning_known,
               COUNT(*) AS call_count,
               COUNT(DISTINCT session_id) AS session_count,
               COALESCE(SUM(total_tokens), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
             FROM usage_calls
             WHERE ${where.sql}
             GROUP BY ${col}
             ORDER BY total_tokens DESC, gkey ASC
             LIMIT ?`,
          )
          .all(...where.params, limit) as Array<{
          gkey: string;
          channel_kind: string;
          wire_api: string | null;
          endpoint_host: string | null;
          runtime: string;
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          cache_write_1h_tokens: number;
          cache_write_1h_known: number;
          reasoning_tokens: number;
          reasoning_known: number;
          call_count: number;
          session_count: number;
          total_tokens: number;
          exact_tokens: number;
        }>;

        for (const row of groupRows) {
          const metrics = buildMetrics({
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens,
            cacheReadTokens: row.cache_read_tokens,
            cacheWriteTokens: row.cache_write_tokens,
            cacheWrite1hTokens: row.cache_write_1h_known > 0 ? row.cache_write_1h_tokens : null,
            reasoningTokens: row.reasoning_known > 0 ? row.reasoning_tokens : null,
            callCount: row.call_count,
            sessionCount: row.session_count,
            exactTokens: row.exact_tokens,
          });
          const meta =
            groupBy === 'channel'
              ? this.channelMetadata(row.gkey, opts.providersById)
              : { label: row.gkey };
          const devMeta =
            groupBy === 'device' ? this.deviceGroupMetadata(row.gkey, opts.devicesById) : undefined;
          const wireApi = meta.wireApi ?? row.wire_api ?? undefined;
          const endpointHost = meta.endpointHost ?? row.endpoint_host ?? undefined;
          groups.push({
            key: row.gkey,
            label: devMeta ? devMeta.label : meta.label,
            ...(groupBy === 'channel' && { kind: row.channel_kind }),
            ...(wireApi && { wireApi }),
            ...(endpointHost && { endpointHost }),
            ...((groupBy === 'model' || groupBy === 'session') && { runtime: row.runtime }),
            ...(devMeta && {
              ...(devMeta.online !== undefined && { online: devMeta.online }),
              ...(devMeta.local !== undefined && { local: devMeta.local }),
              ...(devMeta.syncStatus && { syncStatus: devMeta.syncStatus }),
              ...(devMeta.lastSyncedAt !== undefined && { lastSyncedAt: devMeta.lastSyncedAt }),
              ...(devMeta.lastSeenAt !== undefined && { lastSeenAt: devMeta.lastSeenAt }),
              ...(devMeta.syncError && { syncError: devMeta.syncError }),
            }),
            metrics,
            share:
              totals.totalTokens > 0
                ? Number((metrics.totalTokens / totals.totalTokens).toFixed(4))
                : 0,
          });
        }
      }
    }

    const pace = this.queryPace(query, tz, nowMs, opts.visibleSessionIds);
    const coverage = this.queryCoverage(opts);

    return {
      range: {
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        tz,
        ...(preset && { preset }),
      },
      totals,
      pace,
      groupBy,
      groups,
      coverage,
      ...(opts.devices && { devices: opts.devices }),
    };
  }

  queryTimeseries(
    query: UsageTimeseriesQuery,
    opts: QueryScopeOptions = {},
  ): UsageTimeseriesResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
    const spanMs = Math.max(0, untilMs - sinceMs);
    const granularity: 'hour' | 'day' =
      query.granularity === 'hour' || query.granularity === 'day'
        ? query.granularity
        : spanMs <= 48 * HOUR_MS
          ? 'hour'
          : 'day';
    const splitBy: UsageSplitBy = query.splitBy ?? 'none';
    const useRollups = opts.visibleSessionIds === undefined && !query.sessionId;

    const splitCol =
      splitBy === 'channel'
        ? 'channel_id'
        : splitBy === 'runtime'
          ? 'runtime'
          : splitBy === 'model'
            ? 'canonical_model'
            : splitBy === 'device'
              ? 'device_id'
              : null;

    interface BucketAccum {
      bucket: string;
      tsMs: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cacheWrite1h: number;
      cacheWrite1hKnown: number;
      reasoning: number;
      reasoningKnown: number;
      calls: number;
      exactTokens: number;
      splits: Map<string, number>;
    }

    const bucketMap = new Map<string, BucketAccum>();
    const seriesTotals = new Map<string, number>();

    const addToBucket = (
      bucketKey: string,
      bucketTsMs: number,
      row: {
        skey?: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        total_tokens: number;
        exact_tokens: number;
      },
    ) => {
      let acc = bucketMap.get(bucketKey);
      if (!acc) {
        acc = {
          bucket: bucketKey,
          tsMs: bucketTsMs,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          cacheWrite1hKnown: 0,
          reasoning: 0,
          reasoningKnown: 0,
          calls: 0,
          exactTokens: 0,
          splits: new Map(),
        };
        bucketMap.set(bucketKey, acc);
      }
      acc.input += row.input_tokens;
      acc.output += row.output_tokens;
      acc.cacheRead += row.cache_read_tokens;
      acc.cacheWrite += row.cache_write_tokens;
      acc.cacheWrite1h += row.cache_write_1h_tokens;
      acc.cacheWrite1hKnown += row.cache_write_1h_known;
      acc.reasoning += row.reasoning_tokens;
      acc.reasoningKnown += row.reasoning_known;
      acc.calls += row.call_count;
      acc.exactTokens += row.exact_tokens;
      if (splitCol && row.skey) {
        acc.splits.set(row.skey, (acc.splits.get(row.skey) ?? 0) + row.total_tokens);
        seriesTotals.set(row.skey, (seriesTotals.get(row.skey) ?? 0) + row.total_tokens);
      }
    };

    if (useRollups) {
      // Use hourly rollups when granularity is 'hour' or within 30d window with non-UTC timezone for local-day fidelity.
      const rollupGranularity: 'hour' | 'day' =
        granularity === 'hour' ||
        (tz !== 'UTC' &&
          spanMs <= 30 * DAY_MS &&
          sinceMs >= nowMs - usageLimits.defaultHourRollupDays * DAY_MS)
          ? 'hour'
          : 'day';
      const where = this.buildRollupsWhere(rollupGranularity, query, sinceMs, untilMs);
      const selectSplit = splitCol ? `${splitCol} AS skey,` : '';
      const groupBySql = splitCol ? `GROUP BY bucket_ms, ${splitCol}` : 'GROUP BY bucket_ms';

      const rows = this.db
        .prepare(
          `SELECT
             bucket_ms,
             ${selectSplit}
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
             COALESCE(SUM(cache_write_1h_known_calls), 0) AS cache_write_1h_known,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(reasoning_known_calls), 0) AS reasoning_known,
             COALESCE(SUM(call_count), 0) AS call_count,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
           FROM usage_rollups
           WHERE ${where.sql}
           ${groupBySql}
           ORDER BY bucket_ms ASC`,
        )
        .all(...where.params) as Array<{
        bucket_ms: number;
        skey?: string;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        total_tokens: number;
        exact_tokens: number;
      }>;

      for (const row of rows) {
        const key =
          granularity === 'hour'
            ? formatLocalHour(row.bucket_ms, tz)
            : formatLocalDay(row.bucket_ms, tz);
        addToBucket(key, row.bucket_ms, row);
      }
    } else {
      const where = this.buildCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
      if (!where.empty) {
        const bucketExpr =
          granularity === 'hour'
            ? `CAST((ts_ms / ${HOUR_MS}) * ${HOUR_MS} AS INTEGER)`
            : `CAST((ts_ms / ${DAY_MS}) * ${DAY_MS} AS INTEGER)`;
        const selectSplit = splitCol ? `${splitCol} AS skey,` : '';
        const groupBySql = splitCol ? `GROUP BY bms, ${splitCol}` : 'GROUP BY bms';

        const rows = this.db
          .prepare(
            `SELECT
               ${bucketExpr} AS bms,
               ${selectSplit}
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
               COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
               COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
               COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
               COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
               COUNT(reasoning_tokens) AS reasoning_known,
               COUNT(*) AS call_count,
               COALESCE(SUM(total_tokens), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
             FROM usage_calls
             WHERE ${where.sql}
             ${groupBySql}
             ORDER BY bms ASC`,
          )
          .all(...where.params) as Array<{
          bms: number;
          skey?: string;
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          cache_write_1h_tokens: number;
          cache_write_1h_known: number;
          reasoning_tokens: number;
          reasoning_known: number;
          call_count: number;
          total_tokens: number;
          exact_tokens: number;
        }>;

        for (const row of rows) {
          const key =
            granularity === 'hour' ? formatLocalHour(row.bms, tz) : formatLocalDay(row.bms, tz);
          addToBucket(key, row.bms, row);
        }
      }
    }

    // Keep top 6 series keys and fold remaining into '__other__' for crisp non-cluttered charts.
    const sortedSeries = [...seriesTotals.entries()].sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    const topKeys = new Set(sortedSeries.slice(0, 6).map(([k]) => k));
    const hasOther = sortedSeries.length > 6;
    const seriesKeys = sortedSeries.slice(0, 6).map(([key]) => ({
      key,
      label:
        splitBy === 'channel'
          ? formatChannelLabel(key, opts.providersById)
          : splitBy === 'device'
            ? (opts.devicesById?.get(key)?.name ?? (key === 'local' ? 'Local' : key))
            : key,
    }));
    if (hasOther) {
      seriesKeys.push({ key: '__other__', label: 'Other' });
    }

    const buckets: UsageTimeseriesBucket[] = [...bucketMap.values()]
      .sort((a, b) => a.tsMs - b.tsMs || a.bucket.localeCompare(b.bucket))
      .map((acc) => {
        let splits: Record<string, number> | undefined;
        if (splitCol) {
          splits = {};
          let otherSum = 0;
          for (const [k, v] of acc.splits.entries()) {
            if (topKeys.has(k)) splits[k] = v;
            else otherSum += v;
          }
          if (otherSum > 0) splits['__other__'] = otherSum;
        }
        return {
          bucket: acc.bucket,
          tsMs: acc.tsMs,
          totals: buildMetrics({
            inputTokens: acc.input,
            outputTokens: acc.output,
            cacheReadTokens: acc.cacheRead,
            cacheWriteTokens: acc.cacheWrite,
            cacheWrite1hTokens: acc.cacheWrite1hKnown > 0 ? acc.cacheWrite1h : null,
            reasoningTokens: acc.reasoningKnown > 0 ? acc.reasoning : null,
            callCount: acc.calls,
            sessionCount: 0,
            exactTokens: acc.exactTokens,
          }),
          ...(splits && { splits }),
        };
      });

    let heatmap: UsageHeatmapDay[] | undefined;
    if (query.includeHeatmap !== false) {
      heatmap = this.queryHeatmap(query, tz, nowMs, opts.visibleSessionIds);
    }

    return {
      range: {
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        tz,
        ...(preset && { preset }),
      },
      granularity,
      splitBy,
      tz,
      seriesKeys,
      buckets,
      ...(heatmap && { heatmap }),
      ...(opts.devices && { devices: opts.devices }),
    };
  }

  private queryHeatmap(
    filter: UsageFilterParams,
    tz: string,
    nowMs: number,
    visibleSessionIds?: readonly string[],
  ): UsageHeatmapDay[] {
    const totalDays = 371; // 53 full weeks
    const todayStart = startOfLocalDayMs(nowMs, tz);
    const startMs = todayStart - (totalDays - 1) * DAY_MS;
    const byDate = new Map<string, { totalTokens: number; callCount: number }>();

    if (visibleSessionIds === undefined && !filter.sessionId) {
      const where = this.buildRollupsWhere('day', filter, startMs, nowMs);
      const rows = this.db
        .prepare(
          `SELECT bucket_ms, COALESCE(SUM(total_tokens), 0) AS total_tokens, COALESCE(SUM(call_count), 0) AS call_count
           FROM usage_rollups
           WHERE ${where.sql}
           GROUP BY bucket_ms`,
        )
        .all(...where.params) as Array<{
        bucket_ms: number;
        total_tokens: number;
        call_count: number;
      }>;
      for (const row of rows) {
        const date = formatLocalDay(row.bucket_ms, tz);
        const cur = byDate.get(date) ?? { totalTokens: 0, callCount: 0 };
        cur.totalTokens += row.total_tokens;
        cur.callCount += row.call_count;
        byDate.set(date, cur);
      }
    } else {
      const where = this.buildCallsWhere(filter, startMs, nowMs, visibleSessionIds);
      if (!where.empty) {
        const rows = this.db
          .prepare(
            `SELECT CAST((ts_ms / ${DAY_MS}) * ${DAY_MS} AS INTEGER) AS bms,
                    COALESCE(SUM(total_tokens), 0) AS total_tokens,
                    COUNT(*) AS call_count
             FROM usage_calls
             WHERE ${where.sql}
             GROUP BY bms`,
          )
          .all(...where.params) as Array<{
          bms: number;
          total_tokens: number;
          call_count: number;
        }>;
        for (const row of rows) {
          const date = formatLocalDay(row.bms, tz);
          const cur = byDate.get(date) ?? { totalTokens: 0, callCount: 0 };
          cur.totalTokens += row.total_tokens;
          cur.callCount += row.call_count;
          byDate.set(date, cur);
        }
      }
    }

    const days: Array<{ date: string; totalTokens: number; callCount: number }> = [];
    for (let i = 0; i < totalDays; i++) {
      // Sample mid-day UTC offset from startMs to stay resilient across DST transitions.
      const dayTs = startMs + i * DAY_MS + 12 * HOUR_MS;
      const date = formatLocalDay(dayTs, tz);
      const entry = byDate.get(date);
      days.push({
        date,
        totalTokens: entry?.totalTokens ?? 0,
        callCount: entry?.callCount ?? 0,
      });
    }
    return computeHeatmapLevels(days);
  }

  querySession(
    sessionId: string,
    opts: {
      includeSubagents?: boolean;
      limit?: number;
      device?: string;
      providersById?: ReadonlyMap<string, ProviderProfile>;
      devicesById?: ReadonlyMap<string, UsageDeviceStatus>;
      devices?: UsageDeviceStatus[];
    } = {},
  ): UsageSessionResponse {
    const includeSubagents = opts.includeSubagents !== false;
    const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
    const clauses: string[] = [
      includeSubagents ? '(session_id = ? OR parent_session_id = ?)' : 'session_id = ?',
    ];
    const params: SQLInputValue[] = includeSubagents ? [sessionId, sessionId] : [sessionId];
    if (opts.device) {
      clauses.push('device_id = ?');
      params.push(opts.device);
    }
    const whereSql = clauses.join(' AND ');

    const rows = this.db
      .prepare(`SELECT * FROM usage_calls WHERE ${whereSql} ORDER BY ts_ms DESC, call_key ASC`)
      .all(...params) as unknown as Array<ExistingCallRow & { call_key: string }>;

    const sumRows = (list: typeof rows): UsageTokenMetrics => {
      let input = 0;
      let output = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let cw1h = 0;
      let cw1hKnown = 0;
      let reasoning = 0;
      let reasoningKnown = 0;
      let exactTokens = 0;
      const sessions = new Set<string>();
      for (const r of list) {
        input += r.input_tokens;
        output += r.output_tokens;
        cacheRead += r.cache_read_tokens;
        cacheWrite += r.cache_write_tokens;
        if (r.cache_write_1h_tokens !== null) {
          cw1h += r.cache_write_1h_tokens;
          cw1hKnown++;
        }
        if (r.reasoning_tokens !== null) {
          reasoning += r.reasoning_tokens;
          reasoningKnown++;
        }
        if (r.accuracy === 'exact') exactTokens += r.total_tokens;
        sessions.add(r.session_id);
      }
      return buildMetrics({
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        cacheWrite1hTokens: cw1hKnown > 0 ? cw1h : null,
        reasoningTokens: reasoningKnown > 0 ? reasoning : null,
        callCount: list.length,
        sessionCount: sessions.size,
        exactTokens,
      });
    };

    const subRows = rows.filter(
      (r) => r.parent_session_id === sessionId && r.session_id !== sessionId,
    );
    const subagentIds = new Set(subRows.map((r) => r.session_id));

    const channelBuckets = new Map<string, typeof rows>();
    const modelBuckets = new Map<string, typeof rows>();
    for (const r of rows) {
      const ch = channelBuckets.get(r.channel_id) ?? [];
      ch.push(r);
      channelBuckets.set(r.channel_id, ch);

      const md = modelBuckets.get(r.canonical_model) ?? [];
      md.push(r);
      modelBuckets.set(r.canonical_model, md);
    }

    const byChannel: UsageSessionChannelRow[] = [...channelBuckets.entries()]
      .map(([channelId, list]) => {
        const sample = list[0];
        const meta = this.channelMetadata(channelId, opts.providersById);
        const wireApi = meta.wireApi ?? sample.wire_api ?? undefined;
        const endpointHost = meta.endpointHost ?? sample.endpoint_host ?? undefined;
        return {
          channelId,
          channelKind: sample.channel_kind as UsageChannelKind,
          label: meta.label,
          ...(wireApi && { wireApi }),
          ...(endpointHost && { endpointHost }),
          metrics: sumRows(list),
        };
      })
      .sort((a, b) => b.metrics.totalTokens - a.metrics.totalTokens);

    const byModel: UsageSessionModelRow[] = [...modelBuckets.entries()]
      .map(([canonicalModel, list]) => ({
        canonicalModel,
        rawModels: [...new Set(list.map((r) => r.raw_model))].sort(),
        metrics: sumRows(list),
      }))
      .sort((a, b) => b.metrics.totalTokens - a.metrics.totalTokens);

    const calls: UsageSessionCallItem[] = rows.slice(0, limit).map((r) => ({
      callKey: r.call_key,
      ts: new Date(r.ts_ms).toISOString(),
      runtime: r.runtime,
      deviceId: r.device_id,
      channelId: r.channel_id,
      channelKind: r.channel_kind as UsageChannelKind,
      rawModel: r.raw_model,
      canonicalModel: r.canonical_model,
      sessionId: r.session_id,
      parentSessionId: r.parent_session_id,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      cacheWrite1hTokens: r.cache_write_1h_tokens,
      reasoningTokens: r.reasoning_tokens,
      totalTokens: r.total_tokens,
      accuracy: r.accuracy as UsageAccuracy,
    }));

    const primaryDeviceId = rows[0]?.device_id ?? opts.device;
    const primaryDeviceName = primaryDeviceId
      ? (opts.devicesById?.get(primaryDeviceId)?.name ??
        (primaryDeviceId === 'local' ? 'Local' : undefined))
      : undefined;

    return {
      sessionId,
      ...(primaryDeviceId && { deviceId: primaryDeviceId }),
      ...(primaryDeviceName && { deviceName: primaryDeviceName }),
      totals: sumRows(rows),
      subagentTotals: sumRows(subRows),
      subagentCount: subagentIds.size,
      byChannel,
      byModel,
      calls,
      ...(opts.devices && { devices: opts.devices }),
    };
  }

  querySessions(query: UsageSessionsQuery, opts: QueryScopeOptions = {}): UsageSessionsResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const { sinceMs, untilMs, tz, preset } = resolveTimeRange(query, nowMs);
    const limit = Math.max(1, Math.min(usageLimits.maxLimit, query.limit ?? 50));
    const where = this.buildCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);

    let totals: UsageTokenMetrics = emptyMetrics();
    const sessions: UsageSessionListItem[] = [];

    if (!where.empty) {
      const totalRow = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
             COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COUNT(reasoning_tokens) AS reasoning_known,
             COUNT(*) AS call_count,
             COUNT(DISTINCT COALESCE(parent_session_id, session_id)) AS session_count,
             COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
           FROM usage_calls WHERE ${where.sql}`,
        )
        .get(...where.params) as {
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        session_count: number;
        exact_tokens: number;
      };

      totals = buildMetrics({
        inputTokens: totalRow.input_tokens,
        outputTokens: totalRow.output_tokens,
        cacheReadTokens: totalRow.cache_read_tokens,
        cacheWriteTokens: totalRow.cache_write_tokens,
        cacheWrite1hTokens:
          totalRow.cache_write_1h_known > 0 ? totalRow.cache_write_1h_tokens : null,
        reasoningTokens: totalRow.reasoning_known > 0 ? totalRow.reasoning_tokens : null,
        callCount: totalRow.call_count,
        sessionCount: totalRow.session_count,
        exactTokens: totalRow.exact_tokens,
      });

      const rows = this.db
        .prepare(
          `SELECT
             COALESCE(parent_session_id, session_id) AS root_session_id,
             MAX(runtime) AS runtime,
             MAX(device_id) AS device_id,
             MAX(project_key) AS project_key,
             MAX(ts_ms) AS last_ts,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(cache_write_1h_tokens), 0) AS cache_write_1h_tokens,
             COUNT(cache_write_1h_tokens) AS cache_write_1h_known,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COUNT(reasoning_tokens) AS reasoning_known,
             COUNT(*) AS call_count,
             COUNT(DISTINCT session_id) AS session_count,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
           FROM usage_calls
           WHERE ${where.sql}
           GROUP BY root_session_id
           ORDER BY total_tokens DESC, last_ts DESC
           LIMIT ?`,
        )
        .all(...where.params, limit) as Array<{
        root_session_id: string;
        runtime: string;
        device_id: string;
        project_key: string;
        last_ts: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        cache_write_1h_known: number;
        reasoning_tokens: number;
        reasoning_known: number;
        call_count: number;
        session_count: number;
        total_tokens: number;
        exact_tokens: number;
      }>;

      for (const r of rows) {
        const metrics = buildMetrics({
          inputTokens: r.input_tokens,
          outputTokens: r.output_tokens,
          cacheReadTokens: r.cache_read_tokens,
          cacheWriteTokens: r.cache_write_tokens,
          cacheWrite1hTokens: r.cache_write_1h_known > 0 ? r.cache_write_1h_tokens : null,
          reasoningTokens: r.reasoning_known > 0 ? r.reasoning_tokens : null,
          callCount: r.call_count,
          sessionCount: r.session_count,
          exactTokens: r.exact_tokens,
        });
        const deviceName = opts.devicesById?.get(r.device_id)?.name;
        sessions.push({
          sessionId: r.root_session_id,
          runtime: r.runtime,
          deviceId: r.device_id,
          ...(deviceName && { deviceName }),
          projectKey: r.project_key,
          lastActivityAt: new Date(r.last_ts).toISOString(),
          metrics,
          share:
            totals.totalTokens > 0
              ? Number((metrics.totalTokens / totals.totalTokens).toFixed(4))
              : 0,
        });
      }
    }

    return {
      range: {
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        tz,
        ...(preset && { preset }),
      },
      totals,
      sessions,
      ...(opts.devices && { devices: opts.devices }),
    };
  }

  queryChannels(opts: QueryScopeOptions & { device?: string } = {}): UsageChannelsResponse {
    const nowMs = opts.nowMs ?? Date.now();
    const since30d = nowMs - 30 * DAY_MS;
    const providersById = opts.providersById ?? new Map<string, ProviderProfile>();
    const map = new Map<string, UsageChannelInfo>();

    if (opts.visibleSessionIds !== undefined) {
      if (opts.visibleSessionIds.length === 0) return { channels: [] };
      const where = this.buildCallsWhere(
        opts.device ? { device: opts.device } : {},
        since30d,
        nowMs,
        opts.visibleSessionIds,
      );
      const rows = this.db
        .prepare(
          `SELECT channel_id, MAX(channel_kind) AS channel_kind, MAX(wire_api) AS wire_api,
                  MAX(endpoint_host) AS endpoint_host, COUNT(*) AS calls,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens, MAX(ts_ms) AS last_ts
           FROM usage_calls
           WHERE ${where.sql}
           GROUP BY channel_id`,
        )
        .all(...where.params) as Array<{
        channel_id: string;
        channel_kind: string;
        wire_api: string | null;
        endpoint_host: string | null;
        calls: number;
        total_tokens: number;
        last_ts: number | null;
      }>;
      for (const row of rows) {
        const meta = this.channelMetadata(row.channel_id, providersById);
        const wireApi = meta.wireApi ?? row.wire_api ?? undefined;
        const endpointHost = meta.endpointHost ?? row.endpoint_host ?? undefined;
        map.set(row.channel_id, {
          channelId: row.channel_id,
          channelKind: row.channel_kind as UsageChannelKind,
          label: meta.label,
          ...(wireApi && { wireApi }),
          ...(endpointHost && { endpointHost }),
          activeCalls30d: nonNegativeInt(row.calls),
          totalTokens30d: nonNegativeInt(row.total_tokens),
          lastSeenAt: row.last_ts ? new Date(row.last_ts).toISOString() : null,
        });
      }
      return {
        channels: [...map.values()].sort(
          (a, b) => b.totalTokens30d - a.totalTokens30d || a.channelId.localeCompare(b.channelId),
        ),
      };
    }

    // Admin view: seed all configured public providers (zero secrets) then merge observed 30d stats.
    for (const profile of providersById.values()) {
      const channelId = profile.id === 'native' ? 'native' : `provider:${profile.id}`;
      const channelKind: UsageChannelKind =
        profile.id === 'native'
          ? 'direct'
          : profile.source === 'extension'
            ? 'provider_extension'
            : 'provider_custom';
      let endpointHost: string | undefined;
      if (profile.baseUrl) {
        try {
          endpointHost = new URL(profile.baseUrl).host || undefined;
        } catch {
          endpointHost = undefined;
        }
      }
      map.set(channelId, {
        channelId,
        channelKind,
        label: profile.id === 'native' ? 'Native' : profile.label,
        ...(profile.wireApi && { wireApi: profile.wireApi }),
        ...(endpointHost && { endpointHost }),
        source: profile.source,
        activeCalls30d: 0,
        totalTokens30d: 0,
        lastSeenAt: null,
      });
    }

    const deviceClause = opts.device ? ' AND device_id = ?' : '';
    const deviceParams: SQLInputValue[] = opts.device
      ? [floorDay(since30d), opts.device]
      : [floorDay(since30d)];
    const rows = this.db
      .prepare(
        `SELECT channel_id, MAX(channel_kind) AS channel_kind,
                COALESCE(SUM(call_count), 0) AS calls,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                MAX(bucket_ms) AS last_bucket
         FROM usage_rollups
         WHERE granularity = 'day' AND bucket_ms >= ?${deviceClause}
         GROUP BY channel_id`,
      )
      .all(...deviceParams) as Array<{
      channel_id: string;
      channel_kind: string;
      calls: number;
      total_tokens: number;
      last_bucket: number | null;
    }>;

    for (const row of rows) {
      const existing = map.get(row.channel_id);
      if (existing) {
        existing.activeCalls30d = nonNegativeInt(row.calls);
        existing.totalTokens30d = nonNegativeInt(row.total_tokens);
        existing.lastSeenAt = row.last_bucket ? new Date(row.last_bucket).toISOString() : null;
      } else {
        const meta = this.channelMetadata(row.channel_id, providersById);
        map.set(row.channel_id, {
          channelId: row.channel_id,
          channelKind: row.channel_kind as UsageChannelKind,
          label: meta.label,
          ...(meta.wireApi && { wireApi: meta.wireApi }),
          ...(meta.endpointHost && { endpointHost: meta.endpointHost }),
          activeCalls30d: nonNegativeInt(row.calls),
          totalTokens30d: nonNegativeInt(row.total_tokens),
          lastSeenAt: row.last_bucket ? new Date(row.last_bucket).toISOString() : null,
        });
      }
    }

    return {
      channels: [...map.values()].sort(
        (a, b) => b.totalTokens30d - a.totalTokens30d || a.channelId.localeCompare(b.channelId),
      ),
    };
  }

  /** Export sanitized call rows (zero prompts/text/credentials/absolute paths). */
  queryCallsForExport(
    query: UsageFilterParams,
    opts: QueryScopeOptions = {},
    limit: number = usageLimits.maxExportRows,
  ): UsageSessionCallItem[] {
    const nowMs = opts.nowMs ?? Date.now();
    const { sinceMs, untilMs } = resolveTimeRange(query, nowMs);
    const where = this.buildCallsWhere(query, sinceMs, untilMs, opts.visibleSessionIds);
    if (where.empty) return [];
    const safeLimit = Math.max(1, Math.min(usageLimits.maxExportRows, limit));
    const rows = this.db
      .prepare(
        `SELECT call_key, ts_ms, runtime, device_id, channel_id, channel_kind, raw_model, canonical_model,
                session_id, parent_session_id, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy
         FROM usage_calls
         WHERE ${where.sql}
         ORDER BY ts_ms DESC, call_key ASC
         LIMIT ?`,
      )
      .all(...where.params, safeLimit) as Array<{
      call_key: string;
      ts_ms: number;
      runtime: string;
      device_id: string;
      channel_id: string;
      channel_kind: string;
      raw_model: string;
      canonical_model: string;
      session_id: string;
      parent_session_id: string | null;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      cache_write_1h_tokens: number | null;
      reasoning_tokens: number | null;
      total_tokens: number;
      accuracy: string;
    }>;

    return rows.map((r) => ({
      callKey: r.call_key,
      ts: new Date(r.ts_ms).toISOString(),
      runtime: r.runtime,
      deviceId: r.device_id,
      channelId: r.channel_id,
      channelKind: r.channel_kind as UsageChannelKind,
      rawModel: r.raw_model,
      canonicalModel: r.canonical_model,
      sessionId: r.session_id,
      parentSessionId: r.parent_session_id,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      cacheWrite1hTokens: r.cache_write_1h_tokens,
      reasoningTokens: r.reasoning_tokens,
      totalTokens: r.total_tokens,
      accuracy: r.accuracy as UsageAccuracy,
    }));
  }
}
