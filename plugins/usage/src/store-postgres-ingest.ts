import { randomUUID } from 'node:crypto';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { nonNegativeInt, usageLimits, type UsageCallRecord } from './model.ts';
import {
  DAY_MS,
  floorDay,
  floorHour,
  maxNullable,
  parseIntNum,
  parseNullableInt,
  type NumericLike,
} from './store-helpers.ts';
import type { ExistingCallPgRow, UsagePostgresTables } from './store-postgres-schema.ts';
import type { UsagePruneResult, UsageUpsertCallsOptions } from './store-types.ts';

type RollupDims = {
  runtime: string;
  channelId: string;
  channelKind: string;
  canonicalModel: string;
  deviceId: string;
  projectKey: string;
  isSubagent: number;
  accuracy: string;
};

type RollupDelta = {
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
};

type CallRollupSourceRow = {
  call_key?: string;
  ts_ms: NumericLike;
  runtime: string;
  channel_id: string;
  channel_kind: string;
  canonical_model: string;
  device_id: string;
  project_key: string;
  parent_session_id: string | null;
  accuracy: string;
  input_tokens: NumericLike;
  output_tokens: NumericLike;
  cache_read_tokens: NumericLike;
  cache_write_tokens: NumericLike;
  cache_write_1h_tokens: NumericLike;
  reasoning_tokens: NumericLike;
  total_tokens: NumericLike;
};

async function applyRollupDelta(
  tx: PluginSqlExecutor,
  tables: UsagePostgresTables,
  granularity: 'hour' | 'day',
  bucketMs: number,
  dims: RollupDims,
  delta: RollupDelta,
): Promise<void> {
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
    ],
  );
}

async function applyCallToRollups(
  tx: PluginSqlExecutor,
  tables: UsagePostgresTables,
  tsMs: number,
  dims: RollupDims,
  delta: RollupDelta,
): Promise<void> {
  await applyRollupDelta(tx, tables, 'hour', floorHour(tsMs), dims, delta);
  await applyRollupDelta(tx, tables, 'day', floorDay(tsMs), dims, delta);
}

async function subtractRowFromRollups(
  tx: PluginSqlExecutor,
  tables: UsagePostgresTables,
  row: CallRollupSourceRow,
): Promise<void> {
  const cw1h = parseNullableInt(row.cache_write_1h_tokens);
  const reasoning = parseNullableInt(row.reasoning_tokens);
  await applyCallToRollups(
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
    {
      callCount: -1,
      inputTokens: -parseIntNum(row.input_tokens),
      outputTokens: -parseIntNum(row.output_tokens),
      cacheReadTokens: -parseIntNum(row.cache_read_tokens),
      cacheWriteTokens: -parseIntNum(row.cache_write_tokens),
      cacheWrite1hTokens: -(cw1h ?? 0),
      reasoningTokens: -(reasoning ?? 0),
      reasoningKnownCalls: reasoning !== null ? -1 : 0,
      cacheWrite1hKnownCalls: cw1h !== null ? -1 : 0,
      totalTokens: -parseIntNum(row.total_tokens),
    },
  );
}

export async function deletePgCallsBySourceFile(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  sourceFile: string,
  sourceKind?: string,
): Promise<number> {
  return db.transaction(async (tx) => {
    const res = sourceKind
      ? await tx.query<CallRollupSourceRow>(
          `SELECT ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                  project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                  reasoning_tokens, total_tokens
           FROM ${tables.calls} WHERE source_file = $1 AND source_kind = $2`,
          [sourceFile, sourceKind],
        )
      : await tx.query<CallRollupSourceRow>(
          `SELECT ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
                  project_key, parent_session_id, accuracy, input_tokens, output_tokens,
                  cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                  reasoning_tokens, total_tokens
           FROM ${tables.calls} WHERE source_file = $1`,
          [sourceFile],
        );

    for (const row of res.rows) {
      await subtractRowFromRollups(tx, tables, row);
    }
    if (sourceKind) {
      await tx.query(`DELETE FROM ${tables.calls} WHERE source_file = $1 AND source_kind = $2`, [
        sourceFile,
        sourceKind,
      ]);
    } else {
      await tx.query(`DELETE FROM ${tables.calls} WHERE source_file = $1`, [sourceFile]);
    }
    await tx.query(`DELETE FROM ${tables.rollups} WHERE call_count <= 0 AND total_tokens <= 0`);
    if (res.rows.length > 0) {
      await tx.query(
        `INSERT INTO ${tables.meta} (key, value) VALUES ('node_epoch', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [randomUUID()],
      );
    }
    return res.rows.length;
  });
}

export async function prunePgDeviceCallsExcept(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  deviceId: string,
  keepCallKeys: ReadonlySet<string>,
): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.query<CallRollupSourceRow & { call_key: string }>(
      `SELECT call_key, ts_ms, runtime, channel_id, channel_kind, canonical_model, device_id,
              project_key, parent_session_id, accuracy, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
              reasoning_tokens, total_tokens
       FROM ${tables.calls} WHERE device_id = $1`,
      [deviceId],
    );
    let removed = 0;
    for (const row of res.rows) {
      if (keepCallKeys.has(row.call_key)) continue;
      await subtractRowFromRollups(tx, tables, row);
      await tx.query(`DELETE FROM ${tables.calls} WHERE call_key = $1`, [row.call_key]);
      removed++;
    }
    if (removed > 0) {
      await tx.query(`DELETE FROM ${tables.rollups} WHERE call_count <= 0 AND total_tokens <= 0`);
    }
    return removed;
  });
}

export async function upsertPgCalls(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  records: readonly UsageCallRecord[],
  opts?: UsageUpsertCallsOptions,
): Promise<number> {
  if (records.length === 0) return 0;
  const syncGen = opts?.syncGeneration;
  const exactReplace = opts?.exactReplace === true;
  const fenceDeviceId = opts?.deviceIdForGenFence;
  const expectedIdleGen = opts?.expectedIdleGeneration;
  return db.transaction(async (tx) => {
    if (fenceDeviceId && syncGen !== undefined && syncGen > 0) {
      const genRes = await tx.query<{
        reconcile_generation: NumericLike;
        pending_epoch: string | null;
      }>(
        `SELECT reconcile_generation, pending_epoch FROM ${tables.deviceSyncState} WHERE device_id = $1 FOR UPDATE`,
        [fenceDeviceId],
      );
      const persistedGen = parseIntNum(genRes.rows[0]?.reconcile_generation);
      if (persistedGen !== syncGen || !genRes.rows[0]?.pending_epoch) {
        return 0;
      }
    } else if (fenceDeviceId && expectedIdleGen !== undefined) {
      const genRes = await tx.query<{
        reconcile_generation: NumericLike;
        pending_epoch: string | null;
      }>(
        `SELECT reconcile_generation, pending_epoch FROM ${tables.deviceSyncState} WHERE device_id = $1 FOR UPDATE`,
        [fenceDeviceId],
      );
      const row = genRes.rows[0];
      if (
        row &&
        (parseIntNum(row.reconcile_generation) !== expectedIdleGen || Boolean(row.pending_epoch))
      ) {
        return 0;
      }
    }

    await tx.query(
      `INSERT INTO ${tables.meta} (key, value) VALUES ('next_sync_seq', '0')
       ON CONFLICT (key) DO NOTHING`,
    );
    const seqRes = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.meta} WHERE key = 'next_sync_seq' FOR UPDATE`,
    );
    let nextSeq = Math.max(0, parseIntNum(seqRes.rows[0]?.value));
    let changed = 0;
    let reversedAny = false;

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
            sync_seq, sync_generation
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
          [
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
            syncGen ?? 0,
          ],
        );
        await applyCallToRollups(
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
            isSubagent: parentSessionId ? 1 : 0,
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

      const exInput = parseIntNum(existing.input_tokens);
      const exOutput = parseIntNum(existing.output_tokens);
      const exCacheRead = parseIntNum(existing.cache_read_tokens);
      const exCacheWrite = parseIntNum(existing.cache_write_tokens);
      const exCw1h = parseNullableInt(existing.cache_write_1h_tokens);
      const exReasoning = parseNullableInt(existing.reasoning_tokens);
      const exTotal = parseIntNum(existing.total_tokens);
      const exTs = parseIntNum(existing.ts_ms);

      if (exactReplace) {
        const sameAuthoritative =
          exTs === rec.tsMs &&
          existing.runtime === rec.runtime &&
          existing.channel_id === rec.channelId &&
          existing.channel_kind === rec.channelKind &&
          existing.wire_api === (rec.wireApi ?? null) &&
          existing.endpoint_host === (rec.endpointHost ?? null) &&
          existing.raw_model === rec.rawModel &&
          existing.canonical_model === rec.canonicalModel &&
          existing.device_id === rec.deviceId &&
          existing.session_id === rec.sessionId &&
          existing.parent_session_id === parentSessionId &&
          existing.project_key === rec.projectKey &&
          exInput === input &&
          exOutput === output &&
          exCacheRead === cacheRead &&
          exCacheWrite === cacheWrite &&
          exCw1h === cacheWrite1h &&
          exReasoning === reasoning &&
          exTotal === total &&
          existing.accuracy === rec.accuracy &&
          existing.source_kind === rec.sourceKind;
        if (sameAuthoritative) {
          if (syncGen !== undefined && parseIntNum(existing.sync_generation) !== syncGen) {
            await tx.query(`UPDATE ${tables.calls} SET sync_generation = $1 WHERE call_key = $2`, [
              syncGen,
              rec.callKey,
            ]);
          }
          continue;
        }
        nextSeq += 1;
        reversedAny = true;
        await subtractRowFromRollups(tx, tables, existing);
        await tx.query(
          `UPDATE ${tables.calls} SET
            ts_ms = $1, runtime = $2, channel_id = $3, channel_kind = $4, wire_api = $5,
            endpoint_host = $6, raw_model = $7, canonical_model = $8, device_id = $9,
            session_id = $10, parent_session_id = $11, project_key = $12, input_tokens = $13,
            output_tokens = $14, cache_read_tokens = $15, cache_write_tokens = $16,
            cache_write_1h_tokens = $17, reasoning_tokens = $18, total_tokens = $19,
            accuracy = $20, source_kind = $21, sync_seq = $22,
            sync_generation = COALESCE($23, sync_generation)
          WHERE call_key = $24`,
          [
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
            rec.sourceKind,
            nextSeq,
            syncGen ?? null,
            rec.callKey,
          ],
        );
        await applyCallToRollups(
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
            isSubagent: parentSessionId ? 1 : 0,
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

      const nextInput = Math.max(exInput, input);
      const nextOutput = Math.max(exOutput, output);
      const nextCacheRead = Math.max(exCacheRead, cacheRead);
      const nextCacheWrite = Math.max(exCacheWrite, cacheWrite);
      const nextCw1h = maxNullable(exCw1h, cacheWrite1h);
      const nextReasoning = maxNullable(exReasoning, reasoning);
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
        nextInput !== exInput ||
        nextOutput !== exOutput ||
        nextCacheRead !== exCacheRead ||
        nextCacheWrite !== exCacheWrite ||
        nextCw1h !== exCw1h ||
        nextReasoning !== exReasoning;
      if (!dimsChanged && !metricsChanged) {
        if (syncGen !== undefined && parseIntNum(existing.sync_generation) !== syncGen) {
          await tx.query(`UPDATE ${tables.calls} SET sync_generation = $1 WHERE call_key = $2`, [
            syncGen,
            rec.callKey,
          ]);
        }
        continue;
      }

      nextSeq += 1;
      await tx.query(
        `UPDATE ${tables.calls} SET
          channel_id = $1, channel_kind = $2, wire_api = $3, endpoint_host = $4,
          raw_model = $5, canonical_model = $6, parent_session_id = $7, project_key = $8,
          input_tokens = $9, output_tokens = $10, cache_read_tokens = $11, cache_write_tokens = $12,
          cache_write_1h_tokens = $13, reasoning_tokens = $14, total_tokens = $15, sync_seq = $16,
          sync_generation = COALESCE($17, sync_generation)
        WHERE call_key = $18`,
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
          syncGen ?? null,
          rec.callKey,
        ],
      );

      if (dimsChanged) {
        await subtractRowFromRollups(tx, tables, existing);
        await applyCallToRollups(
          tx,
          tables,
          exTs,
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
            cacheWrite1hTokens: nextCw1h ?? 0,
            reasoningTokens: nextReasoning ?? 0,
            reasoningKnownCalls: nextReasoning !== null ? 1 : 0,
            cacheWrite1hKnownCalls: nextCw1h !== null ? 1 : 0,
            totalTokens: nextTotal,
          },
        );
      } else {
        await applyCallToRollups(
          tx,
          tables,
          exTs,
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
            inputTokens: nextInput - exInput,
            outputTokens: nextOutput - exOutput,
            cacheReadTokens: nextCacheRead - exCacheRead,
            cacheWriteTokens: nextCacheWrite - exCacheWrite,
            cacheWrite1hTokens: (nextCw1h ?? 0) - (exCw1h ?? 0),
            reasoningTokens: (nextReasoning ?? 0) - (exReasoning ?? 0),
            reasoningKnownCalls: (nextReasoning !== null ? 1 : 0) - (exReasoning !== null ? 1 : 0),
            cacheWrite1hKnownCalls: (nextCw1h !== null ? 1 : 0) - (exCw1h !== null ? 1 : 0),
            totalTokens: nextTotal - exTotal,
          },
        );
      }
      changed++;
    }

    if (reversedAny) {
      await tx.query(`DELETE FROM ${tables.rollups} WHERE call_count <= 0 AND total_tokens <= 0`);
    }
    if (changed > 0) {
      await tx.query(`UPDATE ${tables.meta} SET value = $1 WHERE key = 'next_sync_seq'`, [
        String(nextSeq),
      ]);
    }
    return changed;
  });
}

export async function prunePgRetention(
  db: PluginPostgresDatabaseContext,
  tables: UsagePostgresTables,
  nowMs = Date.now(),
  opts: {
    hotRetentionDays?: number;
    hourRollupRetentionDays?: number;
    dayRollupRetentionDays?: number;
  } = {},
): Promise<UsagePruneResult> {
  const hotCutoff = nowMs - (opts.hotRetentionDays ?? usageLimits.defaultHotRetentionDays) * DAY_MS;
  const hourCutoff =
    nowMs - (opts.hourRollupRetentionDays ?? usageLimits.defaultHourRollupDays) * DAY_MS;
  const dayCutoff =
    nowMs - (opts.dayRollupRetentionDays ?? usageLimits.defaultDayRollupDays) * DAY_MS;

  const r1 = await db.query(`DELETE FROM ${tables.calls} WHERE ts_ms < $1`, [hotCutoff]);
  const r2 = await db.query(
    `DELETE FROM ${tables.rollups} WHERE granularity = 'hour' AND bucket_ms < $1`,
    [hourCutoff],
  );
  const r3 = await db.query(
    `DELETE FROM ${tables.rollups} WHERE granularity = 'day' AND bucket_ms < $1`,
    [dayCutoff],
  );
  return {
    prunedCalls: Number(r1.rowCount ?? 0),
    prunedHourRollups: Number(r2.rowCount ?? 0),
    prunedDayRollups: Number(r3.rowCount ?? 0),
  };
}
