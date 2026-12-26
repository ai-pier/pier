import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { normalizeCall, type NormalizedCall } from './file-commit-shared.ts';
import type { UsageCallRecord } from './model.ts';
import { floorDay, floorHour, maxNullable, parseIntNum } from './store-helpers.ts';
import type { UsageUpsertCallsOptions } from './store-types.ts';

interface SqliteCallRow {
  call_key: string;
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
  sync_generation?: number;
}

function applySqliteRollupSigned(
  stmt: StatementSync,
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
  sign: 1 | -1,
  metrics: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h: number | null;
    reasoning: number | null;
    total: number;
  },
): void {
  const cw1h = metrics.cacheWrite1h ?? 0;
  const reasoning = metrics.reasoning ?? 0;
  const reasoningKnown = metrics.reasoning !== null ? sign : 0;
  const cw1hKnown = metrics.cacheWrite1h !== null ? sign : 0;
  for (const [granularity, bucketMs] of [
    ['hour', floorHour(tsMs)],
    ['day', floorDay(tsMs)],
  ] as const) {
    stmt.run(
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
      sign,
      sign * metrics.input,
      sign * metrics.output,
      sign * metrics.cacheRead,
      sign * metrics.cacheWrite,
      sign * cw1h,
      sign * reasoning,
      reasoningKnown,
      cw1hKnown,
      sign * metrics.total,
    );
  }
}

function sqliteCallMatchesAuthoritative(row: SqliteCallRow, next: NormalizedCall): boolean {
  return (
    row.ts_ms === next.tsMs &&
    row.runtime === next.runtime &&
    row.channel_id === next.channelId &&
    row.channel_kind === next.channelKind &&
    row.wire_api === next.wireApi &&
    row.endpoint_host === next.endpointHost &&
    row.raw_model === next.rawModel &&
    row.canonical_model === next.canonicalModel &&
    row.device_id === next.deviceId &&
    row.session_id === next.sessionId &&
    row.parent_session_id === next.parentSessionId &&
    row.project_key === next.projectKey &&
    row.input_tokens === next.input &&
    row.output_tokens === next.output &&
    row.cache_read_tokens === next.cacheRead &&
    row.cache_write_tokens === next.cacheWrite &&
    row.cache_write_1h_tokens === next.cacheWrite1h &&
    row.reasoning_tokens === next.reasoning &&
    row.total_tokens === next.total &&
    row.accuracy === next.accuracy &&
    row.source_kind === next.sourceKind
  );
}

/**
 * Epoch-reconcile SQLite upsert with generation fencing and authoritative exact replacement:
 * - Rejects stale writers whose `syncGeneration` is behind `device_sync_state.reconcile_generation`.
 * - Replaces existing call metrics/dimensions accurately (allowing values to decrease after node
 *   correction/truncation) while reversing old rollup contributions and applying new ones in lockstep.
 */
export function upsertSqliteReconcileCalls(
  db: DatabaseSync,
  upsertRollupStmt: StatementSync,
  records: readonly UsageCallRecord[],
  opts: UsageUpsertCallsOptions,
): number {
  if (records.length === 0) return 0;
  const syncGen = opts.syncGeneration;
  const selectExisting = db.prepare('SELECT * FROM usage_calls WHERE call_key = ?');
  const insertCall = db.prepare(
    `INSERT INTO usage_calls (
      call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
      raw_model, canonical_model, device_id, session_id, parent_session_id, project_key,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_file, source_kind,
      sync_seq, sync_generation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateExact = db.prepare(
    `UPDATE usage_calls SET
      ts_ms = ?, runtime = ?, channel_id = ?, channel_kind = ?, wire_api = ?, endpoint_host = ?,
      raw_model = ?, canonical_model = ?, device_id = ?, session_id = ?, parent_session_id = ?,
      project_key = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
      cache_write_tokens = ?, cache_write_1h_tokens = ?, reasoning_tokens = ?, total_tokens = ?,
      accuracy = ?, source_kind = ?, sync_seq = ?, sync_generation = COALESCE(?, sync_generation)
    WHERE call_key = ?`,
  );
  const touchGeneration =
    syncGen !== undefined
      ? db.prepare('UPDATE usage_calls SET sync_generation = ? WHERE call_key = ?')
      : undefined;

  let changed = 0;
  let reversedAny = false;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (opts.deviceIdForGenFence && syncGen !== undefined && syncGen > 0) {
      const genRow = db
        .prepare(
          'SELECT reconcile_generation, pending_epoch FROM device_sync_state WHERE device_id = ?',
        )
        .get(opts.deviceIdForGenFence) as
        | { reconcile_generation?: number; pending_epoch?: string | null }
        | undefined;
      const persistedGen = parseIntNum(genRow?.reconcile_generation);
      if (persistedGen !== syncGen || !genRow?.pending_epoch) {
        db.exec('ROLLBACK');
        return 0;
      }
    } else if (opts.deviceIdForGenFence && opts.expectedIdleGeneration !== undefined) {
      const genRow = db
        .prepare(
          'SELECT reconcile_generation, pending_epoch FROM device_sync_state WHERE device_id = ?',
        )
        .get(opts.deviceIdForGenFence) as
        | { reconcile_generation?: number; pending_epoch?: string | null }
        | undefined;
      if (
        genRow &&
        (parseIntNum(genRow.reconcile_generation) !== opts.expectedIdleGeneration ||
          Boolean(genRow.pending_epoch))
      ) {
        db.exec('ROLLBACK');
        return 0;
      }
    }

    const storedSeqRow = db
      .prepare("SELECT value FROM usage_meta WHERE key = 'next_sync_seq'")
      .get() as { value: string } | undefined;
    let nextSeq = Math.max(0, parseIntNum(storedSeqRow?.value));

    for (const raw of records) {
      const rec = normalizeCall(raw);
      const existing = selectExisting.get(rec.callKey) as unknown as SqliteCallRow | undefined;
      if (!existing) {
        nextSeq += 1;
        insertCall.run(
          rec.callKey,
          rec.tsMs,
          rec.runtime,
          rec.channelId,
          rec.channelKind,
          rec.wireApi,
          rec.endpointHost,
          rec.rawModel,
          rec.canonicalModel,
          rec.deviceId,
          rec.sessionId,
          rec.parentSessionId,
          rec.projectKey,
          rec.input,
          rec.output,
          rec.cacheRead,
          rec.cacheWrite,
          rec.cacheWrite1h,
          rec.reasoning,
          rec.total,
          rec.accuracy,
          rec.sourceFile,
          rec.sourceKind,
          nextSeq,
          syncGen ?? 0,
        );
        applySqliteRollupSigned(
          upsertRollupStmt,
          rec.tsMs,
          {
            runtime: rec.runtime,
            channelId: rec.channelId,
            channelKind: rec.channelKind,
            canonicalModel: rec.canonicalModel,
            deviceId: rec.deviceId,
            projectKey: rec.projectKey,
            isSubagent: rec.parentSessionId ? 1 : 0,
            accuracy: rec.accuracy,
          },
          1,
          rec,
        );
        changed++;
        continue;
      }

      if (!opts.exactReplace) {
        const nextInput = Math.max(existing.input_tokens, rec.input);
        const nextOutput = Math.max(existing.output_tokens, rec.output);
        const nextCacheRead = Math.max(existing.cache_read_tokens, rec.cacheRead);
        const nextCacheWrite = Math.max(existing.cache_write_tokens, rec.cacheWrite);
        const nextCw1h = maxNullable(existing.cache_write_1h_tokens, rec.cacheWrite1h);
        const nextReasoning = maxNullable(existing.reasoning_tokens, rec.reasoning);
        const nextTotal = nextInput + nextOutput + nextCacheRead + nextCacheWrite;
        const nextRawModel =
          existing.raw_model === 'unknown' && rec.rawModel !== 'unknown'
            ? rec.rawModel
            : existing.raw_model;
        const nextCanonicalModel =
          existing.canonical_model === 'unknown' && rec.canonicalModel !== 'unknown'
            ? rec.canonicalModel
            : existing.canonical_model;
        const nextParent = existing.parent_session_id ?? rec.parentSessionId;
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
        const nextWireApi = existing.wire_api ?? rec.wireApi;
        const nextEndpointHost = existing.endpoint_host ?? rec.endpointHost;
        const rowChanged =
          nextChannelId !== existing.channel_id ||
          nextCanonicalModel !== existing.canonical_model ||
          nextProject !== existing.project_key ||
          Boolean(nextParent) !== Boolean(existing.parent_session_id) ||
          nextInput !== existing.input_tokens ||
          nextOutput !== existing.output_tokens ||
          nextCacheRead !== existing.cache_read_tokens ||
          nextCacheWrite !== existing.cache_write_tokens ||
          nextCw1h !== existing.cache_write_1h_tokens ||
          nextReasoning !== existing.reasoning_tokens;
        if (!rowChanged) continue;
        nextSeq += 1;
        reversedAny = true;
        applySqliteRollupSigned(
          upsertRollupStmt,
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
          -1,
          {
            input: existing.input_tokens,
            output: existing.output_tokens,
            cacheRead: existing.cache_read_tokens,
            cacheWrite: existing.cache_write_tokens,
            cacheWrite1h: existing.cache_write_1h_tokens,
            reasoning: existing.reasoning_tokens,
            total: existing.total_tokens,
          },
        );
        updateExact.run(
          existing.ts_ms,
          existing.runtime,
          nextChannelId,
          nextChannelKind,
          nextWireApi,
          nextEndpointHost,
          nextRawModel,
          nextCanonicalModel,
          existing.device_id,
          existing.session_id,
          nextParent,
          nextProject,
          nextInput,
          nextOutput,
          nextCacheRead,
          nextCacheWrite,
          nextCw1h,
          nextReasoning,
          nextTotal,
          existing.accuracy,
          existing.source_kind,
          nextSeq,
          null,
          rec.callKey,
        );
        applySqliteRollupSigned(
          upsertRollupStmt,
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
          1,
          {
            input: nextInput,
            output: nextOutput,
            cacheRead: nextCacheRead,
            cacheWrite: nextCacheWrite,
            cacheWrite1h: nextCw1h,
            reasoning: nextReasoning,
            total: nextTotal,
          },
        );
        changed++;
        continue;
      }

      if (sqliteCallMatchesAuthoritative(existing, rec)) {
        if (touchGeneration && syncGen !== undefined && existing.sync_generation !== syncGen) {
          touchGeneration.run(syncGen, rec.callKey);
        }
        continue;
      }

      nextSeq += 1;
      reversedAny = true;
      applySqliteRollupSigned(
        upsertRollupStmt,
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
        -1,
        {
          input: existing.input_tokens,
          output: existing.output_tokens,
          cacheRead: existing.cache_read_tokens,
          cacheWrite: existing.cache_write_tokens,
          cacheWrite1h: existing.cache_write_1h_tokens,
          reasoning: existing.reasoning_tokens,
          total: existing.total_tokens,
        },
      );
      updateExact.run(
        rec.tsMs,
        rec.runtime,
        rec.channelId,
        rec.channelKind,
        rec.wireApi,
        rec.endpointHost,
        rec.rawModel,
        rec.canonicalModel,
        rec.deviceId,
        rec.sessionId,
        rec.parentSessionId,
        rec.projectKey,
        rec.input,
        rec.output,
        rec.cacheRead,
        rec.cacheWrite,
        rec.cacheWrite1h,
        rec.reasoning,
        rec.total,
        rec.accuracy,
        rec.sourceKind,
        nextSeq,
        syncGen ?? null,
        rec.callKey,
      );
      applySqliteRollupSigned(
        upsertRollupStmt,
        rec.tsMs,
        {
          runtime: rec.runtime,
          channelId: rec.channelId,
          channelKind: rec.channelKind,
          canonicalModel: rec.canonicalModel,
          deviceId: rec.deviceId,
          projectKey: rec.projectKey,
          isSubagent: rec.parentSessionId ? 1 : 0,
          accuracy: rec.accuracy,
        },
        1,
        rec,
      );
      changed++;
    }

    if (reversedAny) {
      db.exec('DELETE FROM usage_rollups WHERE call_count <= 0 AND total_tokens <= 0');
    }
    if (changed > 0) {
      db.prepare("INSERT OR REPLACE INTO usage_meta (key, value) VALUES ('next_sync_seq', ?)").run(
        String(nextSeq),
      );
    }

    db.exec('COMMIT');
    return changed;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
