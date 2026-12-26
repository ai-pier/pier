import { randomUUID } from 'node:crypto';
import type { ProviderProfile } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  nonNegativeInt,
  usageLimits,
  type UsageCallRecord,
  type UsageChannelsResponse,
  type UsageDeviceStatus,
  type UsageFilterParams,
  type UsageSessionCallItem,
  type UsageSessionResponse,
  type UsageSessionsQuery,
  type UsageSessionsResponse,
  type UsageSummaryQuery,
  type UsageSummaryResponse,
  type UsageTimeseriesQuery,
  type UsageTimeseriesResponse,
} from './model.ts';
import {
  buildDeltaPage,
  DAY_MS,
  floorDay,
  mapDeviceSyncRow,
  parseIntNum,
  parseNullableInt,
  type DeltaRowLike,
  type DeviceSyncRowLike,
  type NumericLike,
} from './store-helpers.ts';
import {
  queryPgCallsForExport,
  queryPgChannels,
  queryPgSession,
  queryPgSessionSourceInfo,
  queryPgSessions,
} from './store-postgres-detail.ts';
import type { SessionHealthSourceInfo } from './session-health-disk.ts';
import {
  deletePgCallsBySourceFile,
  prunePgDeviceCallsExcept,
  prunePgRetention,
  upsertPgCalls,
} from './store-postgres-ingest.ts';
import {
  buildPgCallsWhere,
  migrateUsagePostgresSchema,
  usagePostgresTables,
  type UsagePostgresTables,
} from './store-postgres-schema.ts';
import { queryPgSummary, type PgUsageReadContext } from './store-postgres-summary.ts';
import { queryPgObservabilityChannels, queryPgTimeseries } from './store-postgres-timeseries.ts';
import type { UsageObservabilityChannelAggregateRow } from './observability-model.ts';
import type {
  QueryScopeOptions,
  ScanWatermark,
  StoredDeviceSyncState,
  UsageDeltaQueryResult,
  UsageNodeStatusSnapshot,
  UsagePruneResult,
  UsageStoreLike,
} from './store-types.ts';

export class PostgresUsageStore implements UsageStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: UsagePostgresTables;
  private readonly readCtx: PgUsageReadContext;
  private initialized = false;
  private closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.tables = usagePostgresTables(db.schema);
    this.readCtx = {
      db: this.db,
      tables: this.tables,
      getMeta: (key) => this.getMeta(key),
    };
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await migrateUsagePostgresSchema(this.db, this.tables);
    await this.ensureSyncMetadata();
    this.initialized = true;
  }

  close(): void {
    this.closed = true;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.tables.meta} (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value],
    );
  }

  async getMeta(key: string): Promise<string | null> {
    const res = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.tables.meta} WHERE key = $1`,
      [key],
    );
    return res.rows[0]?.value ?? null;
  }

  private async ensureSyncMetadata(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.tables.meta} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        ['node_epoch', randomUUID()],
      );
      await tx.query(
        `INSERT INTO ${this.tables.meta} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        ['next_sync_seq', '0'],
      );
      const seqLock = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.meta} WHERE key = 'next_sync_seq' FOR UPDATE`,
      );
      const maxRes = await tx.query<{ max_seq: NumericLike }>(
        `SELECT COALESCE(MAX(sync_seq), 0) AS max_seq FROM ${this.tables.calls}`,
      );
      const storedSeq = parseIntNum(seqLock.rows[0]?.value);
      let nextSeq = Math.max(storedSeq, parseIntNum(maxRes.rows[0]?.max_seq));

      const unseq = await tx.query<{ call_key: string }>(
        `SELECT call_key FROM ${this.tables.calls} WHERE sync_seq <= 0 ORDER BY ts_ms ASC, call_key ASC`,
      );
      for (const row of unseq.rows) {
        nextSeq += 1;
        await tx.query(`UPDATE ${this.tables.calls} SET sync_seq = $1 WHERE call_key = $2`, [
          nextSeq,
          row.call_key,
        ]);
      }
      if (nextSeq > storedSeq) {
        await tx.query(`UPDATE ${this.tables.meta} SET value = $1 WHERE key = 'next_sync_seq'`, [
          String(nextSeq),
        ]);
      }
    });
  }

  async getEpoch(): Promise<string> {
    const existing = await this.getMeta('node_epoch');
    if (existing) return existing;
    const fresh = randomUUID();
    await this.setMeta('node_epoch', fresh);
    return fresh;
  }

  async bumpEpoch(): Promise<string> {
    const fresh = randomUUID();
    await this.setMeta('node_epoch', fresh);
    return fresh;
  }

  async getLatestSyncSeq(): Promise<number> {
    const stored = parseIntNum(await this.getMeta('next_sync_seq'));
    const res = await this.db.query<{ max_seq: NumericLike }>(
      `SELECT COALESCE(MAX(sync_seq), 0) AS max_seq FROM ${this.tables.calls}`,
    );
    return Math.max(stored, parseIntNum(res.rows[0]?.max_seq));
  }

  async getNodeStatusSnapshot(): Promise<UsageNodeStatusSnapshot> {
    const agg = await this.db.query<{
      cnt: NumericLike;
      min_ts: NumericLike;
      max_ts: NumericLike;
    }>(
      `SELECT COUNT(*) AS cnt, MIN(ts_ms) AS min_ts, MAX(ts_ms) AS max_ts FROM ${this.tables.calls}`,
    );
    const wm = await this.db.query<{ cnt: NumericLike }>(
      `SELECT COUNT(*) AS cnt FROM ${this.tables.watermarks}`,
    );
    const rt = await this.db.query<{ runtime: string }>(
      `SELECT DISTINCT runtime FROM ${this.tables.watermarks}
       UNION
       SELECT DISTINCT runtime FROM ${this.tables.calls}`,
    );
    return {
      epoch: await this.getEpoch(),
      latestCursor: await this.getLatestSyncSeq(),
      totalCalls: nonNegativeInt(parseIntNum(agg.rows[0]?.cnt)),
      filesTracked: nonNegativeInt(parseIntNum(wm.rows[0]?.cnt)),
      runtimesScanned: rt.rows.map((r) => r.runtime).sort(),
      lastScanAt: await this.getMeta('last_scan_at'),
      oldestTsMs: parseNullableInt(agg.rows[0]?.min_ts),
      newestTsMs: parseNullableInt(agg.rows[0]?.max_ts),
    };
  }

  async queryDelta(
    opts: {
      sinceCursor?: number;
      sinceTimestamp?: number;
      limit?: number;
      maxBytes?: number;
    } = {},
  ): Promise<UsageDeltaQueryResult> {
    const sinceCursor = nonNegativeInt(opts.sinceCursor ?? 0);
    const hasSinceTs =
      typeof opts.sinceTimestamp === 'number' &&
      Number.isFinite(opts.sinceTimestamp) &&
      opts.sinceTimestamp > 0;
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
    const params: unknown[] = [sinceCursor];
    const clauses = ['sync_seq > $1'];
    if (hasSinceTs) {
      params.push(Math.floor(opts.sinceTimestamp!));
      clauses.push(`ts_ms >= $${params.length}`);
    }
    params.push(limit + 1);
    const res = await this.db.query<DeltaRowLike>(
      `SELECT sync_seq, call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
              raw_model, canonical_model, session_id, parent_session_id, project_key,
              input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_kind
       FROM ${this.tables.calls}
       WHERE ${clauses.join(' AND ')}
       ORDER BY sync_seq ASC
       LIMIT $${params.length}`,
      params,
    );
    const page = buildDeltaPage(res.rows, limit, maxBytes, sinceCursor);
    return {
      epoch: await this.getEpoch(),
      ...page,
      latestCursor: await this.getLatestSyncSeq(),
    };
  }

  async upsertDeviceSyncState(state: StoredDeviceSyncState): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.tables.deviceSyncState} (
        device_id, device_name, role, is_local, owner_id, platform,
        last_cursor, node_epoch, last_sync_at, last_success_at, last_seen_at,
        last_sync_duration_ms, calls_synced_total, files_tracked, runtimes_json,
        last_error, last_error_code, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (device_id) DO UPDATE SET
        device_name = EXCLUDED.device_name,
        role = EXCLUDED.role,
        is_local = EXCLUDED.is_local,
        owner_id = EXCLUDED.owner_id,
        platform = EXCLUDED.platform,
        last_cursor = EXCLUDED.last_cursor,
        node_epoch = EXCLUDED.node_epoch,
        last_sync_at = EXCLUDED.last_sync_at,
        last_success_at = COALESCE(EXCLUDED.last_success_at, ${this.tables.deviceSyncState}.last_success_at),
        last_seen_at = COALESCE(EXCLUDED.last_seen_at, ${this.tables.deviceSyncState}.last_seen_at),
        last_sync_duration_ms = EXCLUDED.last_sync_duration_ms,
        calls_synced_total = EXCLUDED.calls_synced_total,
        files_tracked = EXCLUDED.files_tracked,
        runtimes_json = EXCLUDED.runtimes_json,
        last_error = EXCLUDED.last_error,
        last_error_code = EXCLUDED.last_error_code,
        status = EXCLUDED.status`,
      [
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
      ],
    );
  }

  async getDeviceSyncState(deviceId: string): Promise<StoredDeviceSyncState | undefined> {
    const res = await this.db.query<DeviceSyncRowLike>(
      `SELECT * FROM ${this.tables.deviceSyncState} WHERE device_id = $1`,
      [deviceId],
    );
    return res.rows[0] ? mapDeviceSyncRow(res.rows[0]) : undefined;
  }

  async listDeviceSyncStates(): Promise<StoredDeviceSyncState[]> {
    const res = await this.db.query<DeviceSyncRowLike>(
      `SELECT * FROM ${this.tables.deviceSyncState} ORDER BY is_local DESC, device_name ASC`,
    );
    return res.rows.map(mapDeviceSyncRow);
  }

  async listHistoricalDeviceIds(): Promise<string[]> {
    const res = await this.db.query<{ device_id: string }>(
      `SELECT DISTINCT device_id FROM ${this.tables.rollups} WHERE granularity = 'day'
       UNION
       SELECT DISTINCT device_id FROM ${this.tables.calls}
       UNION
       SELECT device_id FROM ${this.tables.deviceSyncState}`,
    );
    return res.rows.map((r) => r.device_id).filter(Boolean);
  }

  async queryDevice30dTotals(
    opts: { visibleSessionIds?: readonly string[]; nowMs?: number } = {},
  ): Promise<Map<string, { totalTokens: number; callCount: number }>> {
    const nowMs = opts.nowMs ?? Date.now();
    const since30d = nowMs - 30 * DAY_MS;
    const out = new Map<string, { totalTokens: number; callCount: number }>();

    if (opts.visibleSessionIds !== undefined) {
      if (opts.visibleSessionIds.length === 0) return out;
      const where = buildPgCallsWhere({}, since30d, nowMs, opts.visibleSessionIds);
      const res = await this.db.query<{
        device_id: string;
        total_tokens: NumericLike;
        calls: NumericLike;
      }>(
        `SELECT device_id, COALESCE(SUM(total_tokens), 0) AS total_tokens, COUNT(*) AS calls
         FROM ${this.tables.calls} WHERE ${where.sql} GROUP BY device_id`,
        where.params,
      );
      for (const r of res.rows) {
        out.set(r.device_id, {
          totalTokens: nonNegativeInt(parseIntNum(r.total_tokens)),
          callCount: nonNegativeInt(parseIntNum(r.calls)),
        });
      }
      return out;
    }

    const res = await this.db.query<{
      device_id: string;
      total_tokens: NumericLike;
      calls: NumericLike;
    }>(
      `SELECT device_id, COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(call_count), 0) AS calls
       FROM ${this.tables.rollups}
       WHERE granularity = 'day' AND bucket_ms >= $1
       GROUP BY device_id`,
      [floorDay(since30d)],
    );
    for (const r of res.rows) {
      out.set(r.device_id, {
        totalTokens: nonNegativeInt(parseIntNum(r.total_tokens)),
        callCount: nonNegativeInt(parseIntNum(r.calls)),
      });
    }
    return out;
  }

  async getWatermark(filePath: string): Promise<ScanWatermark | undefined> {
    const res = await this.db.query<{
      file_path: string;
      runtime: string;
      root_dir: string;
      inode: string;
      byte_offset: NumericLike;
      file_size: NumericLike;
      mtime_ms: NumericLike;
      parser_state_json: string | null;
      updated_at: string;
    }>(
      `SELECT file_path, runtime, root_dir, inode, byte_offset, file_size, mtime_ms,
              parser_state_json, updated_at
       FROM ${this.tables.watermarks} WHERE file_path = $1`,
      [filePath],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      filePath: row.file_path,
      runtime: row.runtime,
      rootDir: row.root_dir,
      inode: row.inode,
      byteOffset: parseIntNum(row.byte_offset),
      fileSize: parseIntNum(row.file_size),
      mtimeMs: parseIntNum(row.mtime_ms),
      parserStateJson: row.parser_state_json,
      updatedAt: row.updated_at,
    };
  }

  async saveWatermark(wm: ScanWatermark): Promise<void> {
    await this.db.query(
      `INSERT INTO ${this.tables.watermarks} (
        file_path, runtime, root_dir, inode, byte_offset, file_size, mtime_ms, parser_state_json, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (file_path) DO UPDATE SET
        runtime = EXCLUDED.runtime,
        root_dir = EXCLUDED.root_dir,
        inode = EXCLUDED.inode,
        byte_offset = EXCLUDED.byte_offset,
        file_size = EXCLUDED.file_size,
        mtime_ms = EXCLUDED.mtime_ms,
        parser_state_json = EXCLUDED.parser_state_json,
        updated_at = EXCLUDED.updated_at`,
      [
        wm.filePath,
        wm.runtime,
        wm.rootDir,
        wm.inode,
        wm.byteOffset,
        wm.fileSize,
        wm.mtimeMs,
        wm.parserStateJson,
        wm.updatedAt,
      ],
    );
  }

  async resetAllWatermarks(): Promise<void> {
    await this.db.query(`DELETE FROM ${this.tables.watermarks}`);
  }

  deleteCallsBySourceFile(sourceFile: string, sourceKind?: string): Promise<number> {
    return deletePgCallsBySourceFile(this.db, this.tables, sourceFile, sourceKind);
  }

  pruneDeviceCallsExcept(deviceId: string, keepCallKeys: ReadonlySet<string>): Promise<number> {
    return prunePgDeviceCallsExcept(this.db, this.tables, deviceId, keepCallKeys);
  }

  deleteCallsByDevice(deviceId: string): Promise<number> {
    return this.pruneDeviceCallsExcept(deviceId, new Set());
  }

  upsertCalls(records: readonly UsageCallRecord[]): Promise<number> {
    return upsertPgCalls(this.db, this.tables, records);
  }

  pruneRetention(
    nowMs = Date.now(),
    opts: {
      hotRetentionDays?: number;
      hourRollupRetentionDays?: number;
      dayRollupRetentionDays?: number;
    } = {},
  ): Promise<UsagePruneResult> {
    return prunePgRetention(this.db, this.tables, nowMs, opts);
  }

  querySummary(
    query: UsageSummaryQuery,
    opts: QueryScopeOptions = {},
  ): Promise<UsageSummaryResponse> {
    return queryPgSummary(this.readCtx, query, opts);
  }

  queryTimeseries(
    query: UsageTimeseriesQuery,
    opts: QueryScopeOptions = {},
  ): Promise<UsageTimeseriesResponse> {
    return queryPgTimeseries(this.readCtx, query, opts);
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
  ): Promise<UsageSessionResponse> {
    return queryPgSession(this.readCtx, sessionId, opts);
  }

  getSessionSourceInfo(
    sessionId: string,
    opts: { device?: string } = {},
  ): Promise<SessionHealthSourceInfo | undefined> {
    return queryPgSessionSourceInfo(this.readCtx, sessionId, opts);
  }

  querySessions(
    query: UsageSessionsQuery,
    opts: QueryScopeOptions = {},
  ): Promise<UsageSessionsResponse> {
    return queryPgSessions(this.readCtx, query, opts);
  }

  queryChannels(
    opts: QueryScopeOptions & { device?: string } = {},
  ): Promise<UsageChannelsResponse> {
    return queryPgChannels(this.readCtx, opts);
  }

  queryCallsForExport(
    query: UsageFilterParams,
    opts: QueryScopeOptions = {},
    limit: number = usageLimits.maxExportRows,
  ): Promise<UsageSessionCallItem[]> {
    return queryPgCallsForExport(this.readCtx, query, opts, limit);
  }

  queryObservabilityChannels(
    filter: UsageFilterParams,
    sinceMs: number,
    untilMs: number,
    opts: QueryScopeOptions & { exclusiveUntil?: boolean } = {},
  ): Promise<UsageObservabilityChannelAggregateRow[]> {
    return queryPgObservabilityChannels(this.readCtx, filter, sinceMs, untilMs, opts);
  }
}
