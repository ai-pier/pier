import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { deduplicateIncoming, type NormalizedCall } from './file-commit-shared.ts';
import {
  floorDay,
  floorHour,
  maxNullable,
  parseIntNum,
  parseNullableInt,
} from './store-helpers.ts';
import type { ExistingCallPgRow, UsagePostgresTables } from './store-postgres-schema.ts';
import type { UsageFileCommitInput, UsageFileCommitResult } from './store-types.ts';

async function applyPgRollup(
  tx: PluginSqlExecutor,
  tables: UsagePostgresTables,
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
): Promise<void> {
  const cw1h = metrics.cacheWrite1h ?? 0;
  const reasoning = metrics.reasoning ?? 0;
  const reasoningKnown = metrics.reasoning !== null ? sign : 0;
  const cw1hKnown = metrics.cacheWrite1h !== null ? sign : 0;
  for (const [granularity, bucketMs] of [
    ['hour', floorHour(tsMs)],
    ['day', floorDay(tsMs)],
  ] as const) {
    await tx.query(
      `INSERT INTO ${tables.rollups} (
        granularity, bucket_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
        project_key, is_subagent, accuracy,
        call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, reasoning_tokens, reasoning_known_calls, cache_write_1h_known_calls, total_tokens
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      ON CONFLICT (
        granularity, bucket_ms, runtime, channel_id, canonical_model, device_id, project_key, is_subagent, accuracy
      ) DO UPDATE SET
        channel_kind = EXCLUDED.channel_kind,
        call_count = GREATEST(0, ${tables.rollups}.call_count + EXCLUDED.call_count),
        input_tokens = GREATEST(0, ${tables.rollups}.input_tokens + EXCLUDED.input_tokens),
        output_tokens = GREATEST(0, ${tables.rollups}.output_tokens + EXCLUDED.output_tokens),
        cache_read_tokens = GREATEST(0, ${tables.rollups}.cache_read_tokens + EXCLUDED.cache_read_tokens),
        cache_write_tokens = GREATEST(0, ${tables.rollups}.cache_write_tokens + EXCLUDED.cache_write_tokens),
        cache_write_1h_tokens = GREATEST(0, ${tables.rollups}.cache_write_1h_tokens + EXCLUDED.cache_write_1h_tokens),
        reasoning_tokens = GREATEST(0, ${tables.rollups}.reasoning_tokens + EXCLUDED.reasoning_tokens),
        reasoning_known_calls = GREATEST(0, ${tables.rollups}.reasoning_known_calls + EXCLUDED.reasoning_known_calls),
        cache_write_1h_known_calls = GREATEST(0, ${tables.rollups}.cache_write_1h_known_calls + EXCLUDED.cache_write_1h_known_calls),
        total_tokens = GREATEST(0, ${tables.rollups}.total_tokens + EXCLUDED.total_tokens)`,
      [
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
      ],
    );
  }
}

function pgRowEqualsCall(row: ExistingCallPgRow, next: NormalizedCall): boolean {
  return (
    parseIntNum(row.ts_ms) === next.tsMs &&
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
    parseIntNum(row.input_tokens) === next.input &&
    parseIntNum(row.output_tokens) === next.output &&
    parseIntNum(row.cache_read_tokens) === next.cacheRead &&
    parseIntNum(row.cache_write_tokens) === next.cacheWrite &&
    parseNullableInt(row.cache_write_1h_tokens) === next.cacheWrite1h &&
    parseNullableInt(row.reasoning_tokens) === next.reasoning &&
    parseIntNum(row.total_tokens) === next.total &&
    row.accuracy === next.accuracy &&
    row.source_file === next.sourceFile &&
    row.source_kind === next.sourceKind
  );
}

/**
 * Single-file, single-transaction PostgreSQL commit symmetric with `commitSqliteFileScan`.
 */
export async function commitPgFileScan(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  input: UsageFileCommitInput,
): Promise<UsageFileCommitResult> {
  const incomingMap = deduplicateIncoming(input.calls);

  return db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO ${tables.meta} (key, value) VALUES ('next_sync_seq', '0')
       ON CONFLICT (key) DO NOTHING`,
    );
    const seqRes = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.meta} WHERE key = 'next_sync_seq' FOR UPDATE`,
    );
    let nextSeq = Math.max(0, parseIntNum(seqRes.rows[0]?.value));
    let callsUpserted = 0;
    let callsDeleted = 0;

    const subtractPgRow = async (row: ExistingCallPgRow) => {
      await applyPgRollup(
        tx,
        tables,
        parseIntNum(row.ts_ms),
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
          input: parseIntNum(row.input_tokens),
          output: parseIntNum(row.output_tokens),
          cacheRead: parseIntNum(row.cache_read_tokens),
          cacheWrite: parseIntNum(row.cache_write_tokens),
          cacheWrite1h: parseNullableInt(row.cache_write_1h_tokens),
          reasoning: parseNullableInt(row.reasoning_tokens),
          total: parseIntNum(row.total_tokens),
        },
      );
    };

    const addPgCall = async (rec: NormalizedCall) => {
      await applyPgRollup(
        tx,
        tables,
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
      const existingRes = await tx.query<ExistingCallPgRow>(
        `SELECT * FROM ${tables.calls} WHERE source_file = $1 FOR UPDATE`,
        [input.filePath],
      );
      for (const row of existingRes.rows) {
        if (!incomingMap.has(row.call_key)) {
          await subtractPgRow(row);
          await tx.query(`DELETE FROM ${tables.calls} WHERE call_key = $1`, [row.call_key]);
          callsDeleted++;
        }
      }
    } else if (input.purgeSourceKind) {
      const purgedRes = await tx.query<ExistingCallPgRow>(
        `SELECT * FROM ${tables.calls} WHERE source_file = $1 AND source_kind = $2 FOR UPDATE`,
        [input.filePath, input.purgeSourceKind],
      );
      for (const row of purgedRes.rows) {
        await subtractPgRow(row);
        await tx.query(`DELETE FROM ${tables.calls} WHERE call_key = $1`, [row.call_key]);
        callsDeleted++;
      }
    }

    for (const rec of incomingMap.values()) {
      const existingRes = await tx.query<ExistingCallPgRow>(
        `SELECT * FROM ${tables.calls} WHERE call_key = $1 FOR UPDATE`,
        [rec.callKey],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        nextSeq += 1;
        await tx.query(
          `INSERT INTO ${tables.calls} (
            call_key, ts_ms, runtime, channel_id, channel_kind, wire_api, endpoint_host,
            raw_model, canonical_model, device_id, session_id, parent_session_id, project_key,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            cache_write_1h_tokens, reasoning_tokens, total_tokens, accuracy, source_file, source_kind,
            sync_seq
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
          [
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
          ],
        );
        await addPgCall(rec);
        callsUpserted++;
        continue;
      }

      if (input.replaceAllForFile) {
        if (pgRowEqualsCall(existing, rec)) continue;
        nextSeq += 1;
        await subtractPgRow(existing);
        await tx.query(
          `UPDATE ${tables.calls} SET
            ts_ms = $1, runtime = $2, channel_id = $3, channel_kind = $4, wire_api = $5,
            endpoint_host = $6, raw_model = $7, canonical_model = $8, device_id = $9,
            session_id = $10, parent_session_id = $11, project_key = $12, input_tokens = $13,
            output_tokens = $14, cache_read_tokens = $15, cache_write_tokens = $16,
            cache_write_1h_tokens = $17, reasoning_tokens = $18, total_tokens = $19,
            accuracy = $20, source_file = $21, source_kind = $22, sync_seq = $23
          WHERE call_key = $24`,
          [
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
          ],
        );
        await addPgCall(rec);
        callsUpserted++;
        continue;
      }

      const exInput = parseIntNum(existing.input_tokens);
      const exOutput = parseIntNum(existing.output_tokens);
      const exCacheRead = parseIntNum(existing.cache_read_tokens);
      const exCacheWrite = parseIntNum(existing.cache_write_tokens);
      const exCw1h = parseNullableInt(existing.cache_write_1h_tokens);
      const exReasoning = parseNullableInt(existing.reasoning_tokens);
      const nextInput = Math.max(exInput, rec.input);
      const nextOutput = Math.max(exOutput, rec.output);
      const nextCacheRead = Math.max(exCacheRead, rec.cacheRead);
      const nextCacheWrite = Math.max(exCacheWrite, rec.cacheWrite);
      const nextCw1h = maxNullable(exCw1h, rec.cacheWrite1h);
      const nextReasoning = maxNullable(exReasoning, rec.reasoning);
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
        nextInput !== exInput ||
        nextOutput !== exOutput ||
        nextCacheRead !== exCacheRead ||
        nextCacheWrite !== exCacheWrite ||
        nextCw1h !== exCw1h ||
        nextReasoning !== exReasoning;
      if (!changed) continue;

      nextSeq += 1;
      await subtractPgRow(existing);
      await tx.query(
        `UPDATE ${tables.calls} SET
          channel_id = $1, channel_kind = $2, wire_api = $3, endpoint_host = $4,
          raw_model = $5, canonical_model = $6, parent_session_id = $7, project_key = $8,
          input_tokens = $9, output_tokens = $10, cache_read_tokens = $11, cache_write_tokens = $12,
          cache_write_1h_tokens = $13, reasoning_tokens = $14, total_tokens = $15, sync_seq = $16
        WHERE call_key = $17`,
        [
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
          nextCw1h,
          nextReasoning,
          nextTotal,
          nextSeq,
          rec.callKey,
        ],
      );
      await addPgCall({
        ...rec,
        tsMs: parseIntNum(existing.ts_ms),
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
      await tx.query(`DELETE FROM ${tables.rollups} WHERE call_count <= 0 AND total_tokens <= 0`);
      await tx.query(
        `INSERT INTO ${tables.meta} (key, value) VALUES ('node_epoch', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [randomUUID()],
      );
    }
    if (callsUpserted > 0) {
      await tx.query(`UPDATE ${tables.meta} SET value = $1 WHERE key = 'next_sync_seq'`, [
        String(nextSeq),
      ]);
    }

    const wm = input.watermark;
    await tx.query(
      `INSERT INTO ${tables.watermarks} (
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

    return { callsUpserted, callsDeleted };
  });
}
