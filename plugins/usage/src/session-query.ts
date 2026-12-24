import { LRUCache } from 'lru-cache';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  buildMetrics,
  nonNegativeInt,
  type UsageSessionCallItem,
  type UsageTokenMetrics,
} from './model.ts';
import { evaluateSessionHealthFromCalls, type SessionHealthSummary } from './session-health.ts';
import { inferStorageKindFromSource, type SessionHealthSourceInfo } from './session-health-disk.ts';

export const SESSION_CACHE_TTL_MS = 5_000;
export const SESSION_CACHE_MAX_ENTRIES = 128;

export function countDistinctSessions(
  db: DatabaseSync,
  where: { sql: string; params: SQLInputValue[]; timeOnly: boolean },
): number {
  const filtered = `SELECT COUNT(DISTINCT session_id) AS cnt FROM usage_calls WHERE ${where.sql}`;
  // If the time range covers all retained calls, count in session index order
  // without a temporary DISTINCT tree. Both time-index probes and the count
  // share one SQLite snapshot, including during concurrent ingestion or pruning.
  const sql = where.timeOnly
    ? `SELECT CASE
         WHEN EXISTS (SELECT 1 FROM usage_calls WHERE ts_ms < ?)
           OR EXISTS (SELECT 1 FROM usage_calls WHERE ts_ms > ?)
         THEN (${filtered})
         ELSE (SELECT COUNT(DISTINCT session_id) FROM usage_calls)
       END AS cnt`
    : filtered;
  const params = where.timeOnly ? [...where.params, ...where.params] : where.params;
  const row = db.prepare(sql).get(...params) as { cnt: number };
  return row.cnt;
}

interface TotalsAggRow {
  call_count: number;
  session_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cw1h_sum: number | null;
  cw1h_known: number;
  reasoning_sum: number | null;
  reasoning_known: number;
  exact_tokens: number;
}

interface GroupAggRow extends TotalsAggRow {
  group_id: string;
  newest_ts: number;
}

interface ChannelMetaRow {
  channel_id: string;
  channel_kind: string;
  wire_api: string | null;
  endpoint_host: string | null;
}

interface RawModelPairRow {
  canonical_model: string;
  raw_model: string;
}

interface SessionCallRow {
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
}

export interface SessionChannelSkeleton {
  channelId: string;
  channelKind: string;
  wireApi: string | null;
  endpointHost: string | null;
  metrics: UsageTokenMetrics;
  newestTs: number;
}

export interface SessionModelSkeleton {
  canonicalModel: string;
  rawModels: string[];
  metrics: UsageTokenMetrics;
  newestTs: number;
}

interface SessionHealthRow {
  call_key: string;
  ts_ms: number;
  runtime: string;
  raw_model: string;
  canonical_model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  source_file: string | null;
  source_kind: string;
}

export interface SessionSkeleton {
  totals: UsageTokenMetrics;
  subagentTotals: UsageTokenMetrics;
  subagentCount: number;
  byChannel: SessionChannelSkeleton[];
  byModel: SessionModelSkeleton[];
  calls: UsageSessionCallItem[];
  health?: SessionHealthSummary;
  primaryDeviceId: string | null;
}

interface SessionWhere {
  sql: string;
  params: SQLInputValue[];
}

function buildSessionWhere(
  sessionId: string,
  includeSubagents: boolean,
  device: string | undefined,
): SessionWhere {
  const clauses = [
    includeSubagents ? '(session_id = ? OR parent_session_id = ?)' : 'session_id = ?',
  ];
  const params: SQLInputValue[] = includeSubagents ? [sessionId, sessionId] : [sessionId];
  if (device) {
    clauses.push('device_id = ?');
    params.push(device);
  }
  return { sql: clauses.join(' AND '), params };
}

const TOTALS_SELECT = `
  COUNT(*) AS call_count,
  COUNT(DISTINCT session_id) AS session_count,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  SUM(cache_write_1h_tokens) AS cw1h_sum,
  COUNT(cache_write_1h_tokens) AS cw1h_known,
  SUM(reasoning_tokens) AS reasoning_sum,
  COUNT(reasoning_tokens) AS reasoning_known,
  COALESCE(SUM(CASE WHEN accuracy = 'exact' THEN total_tokens ELSE 0 END), 0) AS exact_tokens
`;

function metricsFromAgg(row: TotalsAggRow): UsageTokenMetrics {
  return buildMetrics({
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    cacheWrite1hTokens: row.cw1h_known > 0 ? (row.cw1h_sum ?? 0) : null,
    reasoningTokens: row.reasoning_known > 0 ? (row.reasoning_sum ?? 0) : null,
    callCount: row.call_count,
    sessionCount: row.session_count,
    exactTokens: row.exact_tokens,
  });
}

function mapCallItem(r: SessionCallRow): UsageSessionCallItem {
  return {
    callKey: r.call_key,
    ts: new Date(r.ts_ms).toISOString(),
    runtime: r.runtime,
    deviceId: r.device_id,
    channelId: r.channel_id,
    channelKind: r.channel_kind as UsageSessionCallItem['channelKind'],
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
    accuracy: r.accuracy as UsageSessionCallItem['accuracy'],
  };
}

/**
 * SQL-pushdown equivalent of the legacy full-table `SELECT *` + in-JS aggregation
 * in UsageStore.querySession. Only the bounded call page is materialized; every
 * aggregate is computed by SQLite so a session with tens of thousands of rows no
 * longer blocks the event loop while Node sums and buckets them.
 */
export function querySessionSkeleton(
  db: DatabaseSync,
  sessionId: string,
  opts: { includeSubagents: boolean; limit: number; device?: string },
): SessionSkeleton {
  const where = buildSessionWhere(sessionId, opts.includeSubagents, opts.device);

  const totalsRow = db
    .prepare(`SELECT ${TOTALS_SELECT} FROM usage_calls WHERE ${where.sql}`)
    .get(...where.params) as unknown as TotalsAggRow;
  const totals = metricsFromAgg(totalsRow);

  let subagentTotals = metricsFromAgg({
    call_count: 0,
    session_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cw1h_sum: null,
    cw1h_known: 0,
    reasoning_sum: null,
    reasoning_known: 0,
    exact_tokens: 0,
  });
  let subagentCount = 0;
  if (opts.includeSubagents) {
    const subClauses = ['parent_session_id = ?', 'session_id != ?'];
    const subParams: SQLInputValue[] = [sessionId, sessionId];
    if (opts.device) {
      subClauses.push('device_id = ?');
      subParams.push(opts.device);
    }
    const subRow = db
      .prepare(`SELECT ${TOTALS_SELECT} FROM usage_calls WHERE ${subClauses.join(' AND ')}`)
      .get(...subParams) as unknown as TotalsAggRow;
    subagentTotals = metricsFromAgg(subRow);
    subagentCount = subRow.session_count;
  }

  const channelAggRows = db
    .prepare(
      `SELECT channel_id AS group_id, MAX(ts_ms) AS newest_ts, ${TOTALS_SELECT}
       FROM usage_calls WHERE ${where.sql} GROUP BY channel_id`,
    )
    .all(...where.params) as unknown as GroupAggRow[];

  const channelMetaRows = db
    .prepare(
      `SELECT channel_id, channel_kind, wire_api, endpoint_host FROM (
         SELECT channel_id, channel_kind, wire_api, endpoint_host,
           ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY ts_ms DESC, call_key ASC) AS rn
         FROM usage_calls WHERE ${where.sql}
       ) WHERE rn = 1`,
    )
    .all(...where.params) as unknown as ChannelMetaRow[];
  const channelMetaById = new Map(channelMetaRows.map((r) => [r.channel_id, r]));

  const byChannel: SessionChannelSkeleton[] = channelAggRows.map((row) => {
    const meta = channelMetaById.get(row.group_id);
    return {
      channelId: row.group_id,
      channelKind: meta?.channel_kind ?? 'unknown',
      wireApi: meta?.wire_api ?? null,
      endpointHost: meta?.endpoint_host ?? null,
      metrics: metricsFromAgg(row),
      newestTs: row.newest_ts,
    };
  });
  byChannel.sort(
    (a, b) =>
      b.metrics.totalTokens - a.metrics.totalTokens ||
      b.newestTs - a.newestTs ||
      a.channelId.localeCompare(b.channelId),
  );

  const modelAggRows = db
    .prepare(
      `SELECT canonical_model AS group_id, MAX(ts_ms) AS newest_ts, ${TOTALS_SELECT}
       FROM usage_calls WHERE ${where.sql} GROUP BY canonical_model`,
    )
    .all(...where.params) as unknown as GroupAggRow[];

  const rawModelRows = db
    .prepare(
      `SELECT canonical_model, raw_model FROM usage_calls
       WHERE ${where.sql} GROUP BY canonical_model, raw_model`,
    )
    .all(...where.params) as unknown as RawModelPairRow[];
  const rawModelsByModel = new Map<string, Set<string>>();
  for (const row of rawModelRows) {
    const set = rawModelsByModel.get(row.canonical_model) ?? new Set<string>();
    set.add(row.raw_model);
    rawModelsByModel.set(row.canonical_model, set);
  }

  const byModel: SessionModelSkeleton[] = modelAggRows.map((row) => ({
    canonicalModel: row.group_id,
    rawModels: [...(rawModelsByModel.get(row.group_id) ?? [])].sort(),
    metrics: metricsFromAgg(row),
    newestTs: row.newest_ts,
  }));
  byModel.sort(
    (a, b) =>
      b.metrics.totalTokens - a.metrics.totalTokens ||
      b.newestTs - a.newestTs ||
      a.canonicalModel.localeCompare(b.canonicalModel),
  );

  const callRows = db
    .prepare(
      `SELECT call_key, ts_ms, runtime, device_id, channel_id, channel_kind, raw_model,
              canonical_model, session_id, parent_session_id, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, reasoning_tokens,
              total_tokens, accuracy
       FROM usage_calls WHERE ${where.sql}
       ORDER BY ts_ms DESC, call_key ASC LIMIT ?`,
    )
    .all(...where.params, opts.limit) as unknown as SessionCallRow[];

  const mainWhere = buildSessionWhere(sessionId, false, opts.device);
  const mainHealthRows = db
    .prepare(
      `SELECT call_key, ts_ms, runtime, raw_model, canonical_model,
              input_tokens, cache_read_tokens, cache_write_tokens,
              source_file, source_kind
       FROM usage_calls WHERE ${mainWhere.sql}
       ORDER BY ts_ms ASC, call_key ASC`,
    )
    .all(...mainWhere.params) as unknown as SessionHealthRow[];

  let latestSourceFile: string | null = null;
  let latestSourceKind: string | null = null;
  for (let i = mainHealthRows.length - 1; i >= 0; i -= 1) {
    const row = mainHealthRows[i]!;
    if (!latestSourceKind && row.source_kind) latestSourceKind = row.source_kind;
    if (row.source_file) {
      latestSourceFile = row.source_file;
      latestSourceKind = row.source_kind || latestSourceKind;
      break;
    }
  }
  const watermarkRow = latestSourceFile
    ? (db
        .prepare('SELECT file_size FROM scan_watermarks WHERE file_path = ?')
        .get(latestSourceFile) as { file_size: number } | undefined)
    : undefined;
  const watermarkBytes = nonNegativeInt(watermarkRow?.file_size ?? 0);
  const health = evaluateSessionHealthFromCalls({
    callsAscending: mainHealthRows.map((r) => ({
      callKey: r.call_key,
      tsMs: r.ts_ms,
      runtime: r.runtime,
      rawModel: r.raw_model,
      canonicalModel: r.canonical_model,
      inputTokens: r.input_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheWriteTokens: r.cache_write_tokens,
    })),
    disk:
      watermarkBytes > 0
        ? {
            bytes: watermarkBytes,
            storageKind: inferStorageKindFromSource(latestSourceFile, latestSourceKind),
          }
        : undefined,
  });

  return {
    totals,
    subagentTotals,
    subagentCount,
    byChannel,
    byModel,
    calls: callRows.map(mapCallItem),
    ...(health && { health }),
    primaryDeviceId: callRows[0]?.device_id ?? null,
  };
}

export function querySessionSourceInfo(
  db: DatabaseSync,
  sessionId: string,
  device: string | undefined,
): SessionHealthSourceInfo | undefined {
  const clauses = ['session_id = ?'];
  const params: SQLInputValue[] = [sessionId];
  if (device) {
    clauses.push('device_id = ?');
    params.push(device);
  }
  const withFile = db
    .prepare(
      `SELECT source_file, source_kind
       FROM usage_calls
       WHERE ${clauses.join(' AND ')} AND source_file IS NOT NULL
       ORDER BY ts_ms DESC, call_key ASC
       LIMIT 1`,
    )
    .get(...params) as { source_file: string | null; source_kind: string } | undefined;

  if (!withFile) return undefined;
  const watermarkRow = withFile.source_file
    ? (db
        .prepare('SELECT file_size FROM scan_watermarks WHERE file_path = ?')
        .get(withFile.source_file) as { file_size: number } | undefined)
    : undefined;
  return {
    sourceFile: withFile.source_file,
    sourceKind: withFile.source_kind,
    watermarkFileSize: nonNegativeInt(watermarkRow?.file_size ?? 0),
  };
}

export function sessionCacheKey(
  sessionId: string,
  includeSubagents: boolean,
  limit: number,
  device: string | undefined,
): string {
  return `${includeSubagents ? 1 : 0}|${limit}|${device ?? ''}|${sessionId}`;
}

/**
 * Bounded, short-TTL cache for the DB-derived session skeleton. Provider/device
 * labels are request-scoped and applied after the cache read, so only this
 * skeleton is cached. Any ingest/delete/prune clears it; cross-process writers
 * are bounded by the TTL and explicit `refresh` bypass.
 */
export class SessionQueryCache {
  private readonly lru = new LRUCache<string, SessionSkeleton>({
    max: SESSION_CACHE_MAX_ENTRIES,
    ttl: SESSION_CACHE_TTL_MS,
  });

  get(key: string): SessionSkeleton | undefined {
    return this.lru.get(key);
  }

  set(key: string, skeleton: SessionSkeleton): void {
    this.lru.set(key, skeleton);
  }

  clear(): void {
    this.lru.clear();
  }
}
