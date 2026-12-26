import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { deduplicateIncoming, type NormalizedCall } from './file-commit-shared.ts';
import { floorDay, floorHour, maxNullable, parseIntNum } from './store-helpers.ts';
import type { UsageFileCommitInput, UsageFileCommitResult } from './store-types.ts';

interface SqliteExistingRow {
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
}

function runSqliteRollup(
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

function sqliteRowEqualsCall(row: SqliteExistingRow, next: NormalizedCall): boolean {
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
    row.source_file === next.sourceFile &&
    row.source_kind === next.sourceKind
  );
}

/**
 * Single-file, single-transaction SQLite commit: reconciles deleted calls (when `replaceAllForFile`
 * or `purgeSourceKind` is set), upserts parsed calls, maintains rollups in lockstep, and advances
 * `scan_watermarks` atomically.
 */
export function commitSqliteFileScan(
  db: DatabaseSync,
  upsertRollupStmt: StatementSync,
  input: UsageFileCommitInput,
): UsageFileCommitResult {
  const incomingMap = deduplicateIncoming(input.calls);

  const selectByFile = db.prepare('SELECT * FROM usage_calls WHERE source_file = ?');
  const selectByFileKind = db.prepare(
    'SELECT * FROM usage_calls WHERE source_file = ? AND source_kind = ?',
  );
  const selectByKey = db.prepare('SELECT * FROM usage_calls WHERE call_key = ?');
  const deleteByKey = db.prepare('DELETE FROM usage_calls WHERE call_key = ?');
  const insertCall = db.prepare(
    `INSERT INTO usage_calls (
      call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
      raw_model, canonical_model, device_id, session_id, parent_session_id, project_key,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_file, source_kind,
      sync_seq
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateExact = db.prepare(
    `UPDATE usage_calls SET
      ts_ms = ?, runtime = ?, channel_id = ?, channel_kind = ?, wire_api = ?, endpoint_host = ?,
      raw_model = ?, canonical_model = ?, device_id = ?, session_id = ?, parent_session_id = ?,
      project_key = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?,
      cache_write_tokens = ?, cache_write_1h_tokens = ?, reasoning_tokens = ?, total_tokens = ?,
      accuracy = ?, source_file = ?, source_kind = ?, sync_seq = ?
    WHERE call_key = ?`,
  );
  const saveWm = db.prepare(
    `INSERT OR REPLACE INTO scan_watermarks (
      file_path, runtime, root_dir, inode, byte_offset, file_size, mtime_ms, parser_state_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let callsUpserted = 0;
  let callsDeleted = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const seqRow = db.prepare("SELECT value FROM usage_meta WHERE key = 'next_sync_seq'").get() as
      | { value: string }
      | undefined;
    let nextSeq = Math.max(0, parseIntNum(seqRow?.value));

    const subtractExisting = (row: SqliteExistingRow) => {
      runSqliteRollup(
        upsertRollupStmt,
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
        -1,
        {
          input: row.input_tokens,
          output: row.output_tokens,
          cacheRead: row.cache_read_tokens,
          cacheWrite: row.cache_write_tokens,
          cacheWrite1h: row.cache_write_1h_tokens,
          reasoning: row.reasoning_tokens,
          total: row.total_tokens,
        },
      );
    };

    const addCall = (rec: NormalizedCall) => {
      runSqliteRollup(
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
    };

    if (input.replaceAllForFile) {
      const existingRows = selectByFile.all(input.filePath) as unknown as SqliteExistingRow[];
      for (const row of existingRows) {
        if (!incomingMap.has(row.call_key)) {
          subtractExisting(row);
          deleteByKey.run(row.call_key);
          callsDeleted++;
        }
      }
    } else if (input.purgeSourceKind) {
      const purgedRows = selectByFileKind.all(
        input.filePath,
        input.purgeSourceKind,
      ) as unknown as SqliteExistingRow[];
      for (const row of purgedRows) {
        subtractExisting(row);
        deleteByKey.run(row.call_key);
        callsDeleted++;
      }
    }

    for (const rec of incomingMap.values()) {
      const existing = selectByKey.get(rec.callKey) as unknown as SqliteExistingRow | undefined;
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
        );
        addCall(rec);
        callsUpserted++;
        continue;
      }

      if (input.replaceAllForFile) {
        if (sqliteRowEqualsCall(existing, rec)) continue;
        nextSeq += 1;
        subtractExisting(existing);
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
          rec.sourceFile,
          rec.sourceKind,
          nextSeq,
          rec.callKey,
        );
        addCall(rec);
        callsUpserted++;
        continue;
      }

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

      const changed =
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
      if (!changed) continue;

      nextSeq += 1;
      subtractExisting(existing);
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
        existing.source_file,
        existing.source_kind,
        nextSeq,
        rec.callKey,
      );
      addCall({
        ...rec,
        tsMs: existing.ts_ms,
        runtime: existing.runtime,
        channelId: nextChannelId,
        channelKind: nextChannelKind,
        canonicalModel: nextCanonicalModel,
        deviceId: existing.device_id,
        parentSessionId: nextParent,
        projectKey: nextProject,
        input: nextInput,
        output: nextOutput,
        cacheRead: nextCacheRead,
        cacheWrite: nextCacheWrite,
        cacheWrite1h: nextCw1h,
        reasoning: nextReasoning,
        total: nextTotal,
        accuracy: existing.accuracy,
      });
      callsUpserted++;
    }

    if (callsDeleted > 0) {
      db.exec('DELETE FROM usage_rollups WHERE call_count <= 0 AND total_tokens <= 0');
      db.prepare("INSERT OR REPLACE INTO usage_meta (key, value) VALUES ('node_epoch', ?)").run(
        randomUUID(),
      );
    }
    if (callsUpserted > 0) {
      db.prepare("INSERT OR REPLACE INTO usage_meta (key, value) VALUES ('next_sync_seq', ?)").run(
        String(nextSeq),
      );
    }

    const wm = input.watermark;
    saveWm.run(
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

    db.exec('COMMIT');
    return { callsUpserted, callsDeleted };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
