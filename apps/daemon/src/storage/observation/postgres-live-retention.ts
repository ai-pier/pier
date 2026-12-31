import type { PgRunner } from '../postgres.ts';
import type { PostgresEventTableNames } from '../postgres-events-schema.ts';
import { advisoryLockKey } from '../postgres-schema.ts';
import { messageSlot } from '../stream-order.ts';
import {
  classifyLiveMessageRetention,
  LIVE_CURSOR_SETTING_KEY,
  LIVE_MAX_DANGLING_REPORT,
  parseSavedCursor,
  resolveSweepLimits,
  type CandidateLiveRow,
  type DanglingLiveRecord,
  type LiveRetentionCursor,
  type LiveRetentionOptions,
  type LiveRetentionSweepResult,
} from './live-retention.ts';

type PgLiveCandidate = {
  session: string;
  request: string;
  message: string;
  source: string | null;
  at: string;
  interrupted: boolean;
  observed_state: string | null;
  has_observed: boolean;
  has_catalog: boolean;
  has_mark_for_source: boolean;
};

/**
 * PostgreSQL counterpart of {@link sweepSqliteLiveMessages}: uses a non-blocking
 * transaction advisory lock, keyset pagination, bounded <=256 rows / <=5ms budget,
 * and strict CAS deletion writing `stream_ends` + `live_versions` atomically.
 */
export async function sweepPostgresLiveMessages(
  runner: PgRunner,
  tables: PostgresEventTableNames,
  options: LiveRetentionOptions = {},
): Promise<LiveRetentionSweepResult> {
  const started = performance.now();
  const cfg = resolveSweepLimits(options);
  const lockKey = advisoryLockKey('ai-pier:live-messages-sweep', tables.schema);

  const dangling: DanglingLiveRecord[] = [];
  let examined = 0;
  let deleted = 0;
  let casSkipped = 0;
  let protectedActive = 0;
  let protectedInterrupted = 0;
  let hasMore = false;
  let nextCursor: LiveRetentionCursor | undefined;

  await runner.transaction(async (tx) => {
    const lock = await tx.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',
      [lockKey],
    );
    if (lock.rows[0]?.acquired !== true) return;

    const savedRes = await tx.query<{ value: string }>(
      `SELECT value FROM ${tables.settings} WHERE key = $1`,
      [LIVE_CURSOR_SETTING_KEY],
    );
    const cursor = options.cursor ?? parseSavedCursor(savedRes.rows[0]?.value);

    const candRes = cursor
      ? await tx.query<PgLiveCandidate>(
          `SELECT lm.session, lm.request, lm.message, lm.source, lm.at, lm.interrupted,
                  o.state AS observed_state,
                  (o.id IS NOT NULL) AS has_observed,
                  (c.id IS NOT NULL) AS has_catalog,
                  (lm.source IS NOT NULL AND EXISTS (
                    SELECT 1 FROM ${tables.marks} m WHERE m.session = lm.session AND m.id = lm.source
                  )) AS has_mark_for_source
             FROM ${tables.liveMessages} lm
             LEFT JOIN ${tables.observed} o ON o.id = lm.session
             LEFT JOIN ${tables.localCatalog} c ON c.id = lm.session
            WHERE (lm.session, lm.request, lm.message) > ($1, $2, $3)
            ORDER BY lm.session ASC, lm.request ASC, lm.message ASC
            LIMIT $4`,
          [cursor.session, cursor.request, cursor.message, cfg.maxRowsPerRound + 1],
        )
      : await tx.query<PgLiveCandidate>(
          `SELECT lm.session, lm.request, lm.message, lm.source, lm.at, lm.interrupted,
                  o.state AS observed_state,
                  (o.id IS NOT NULL) AS has_observed,
                  (c.id IS NOT NULL) AS has_catalog,
                  (lm.source IS NOT NULL AND EXISTS (
                    SELECT 1 FROM ${tables.marks} m WHERE m.session = lm.session AND m.id = lm.source
                  )) AS has_mark_for_source
             FROM ${tables.liveMessages} lm
             LEFT JOIN ${tables.observed} o ON o.id = lm.session
             LEFT JOIN ${tables.localCatalog} c ON c.id = lm.session
            ORDER BY lm.session ASC, lm.request ASC, lm.message ASC
            LIMIT $1`,
          [cfg.maxRowsPerRound + 1],
        );

    const pageRows = candRes.rows.slice(0, cfg.maxRowsPerRound);
    const moreInTable = candRes.rows.length > cfg.maxRowsPerRound;

    // Batch-load stream_ends for all candidate sessions in a single query.
    const uniqueSessions = [...new Set(pageRows.map((row) => row.session))];
    const streamEndsByKey = new Map<string, string>();
    if (uniqueSessions.length > 0) {
      const endsRes = await tx.query<{
        session: string;
        request: string;
        slot: string;
        outcome: string;
      }>(
        `SELECT session, request, slot, outcome
           FROM ${tables.streamEnds}
          WHERE session = ANY($1::text[])`,
        [uniqueSessions],
      );
      for (const endRow of endsRes.rows) {
        streamEndsByKey.set(`${endRow.session}\0${endRow.request}\0${endRow.slot}`, endRow.outcome);
      }
    }

    const bumpedSessions = new Set<string>();
    for (let i = 0; i < pageRows.length; i += 1) {
      if (i > 0 && performance.now() - started >= cfg.maxBudgetMs) {
        hasMore = true;
        break;
      }
      const raw = pageRows[i]!;
      examined += 1;
      nextCursor = { session: raw.session, request: raw.request, message: raw.message };
      const slot = messageSlot(raw.message);
      const streamEndOutcome =
        streamEndsByKey.get(`${raw.session}\0${raw.request}\0${slot}`) ??
        streamEndsByKey.get(`${raw.session}\0${raw.request}\0request`) ??
        null;
      const candidate: CandidateLiveRow = {
        session: raw.session,
        request: raw.request,
        message: raw.message,
        source: raw.source ?? null,
        at: raw.at,
        interrupted: Boolean(raw.interrupted),
        hasObserved: Boolean(raw.has_observed),
        hasCatalog: Boolean(raw.has_catalog),
        observedState: raw.observed_state ?? null,
        hasMarkForSource: Boolean(raw.has_mark_for_source),
        streamEndOutcome,
      };
      const decision = classifyLiveMessageRetention(candidate, cfg);
      if (decision.action === 'reclaim') {
        const delRes = await tx.query(
          `DELETE FROM ${tables.liveMessages}
            WHERE session = $1 AND request = $2 AND message = $3 AND at = $4
              AND source IS NOT DISTINCT FROM $5
              AND interrupted = $6`,
          [
            candidate.session,
            candidate.request,
            candidate.message,
            candidate.at,
            candidate.source,
            candidate.interrupted,
          ],
        );
        if ((delRes.rowCount ?? 0) > 0) {
          deleted += delRes.rowCount ?? 0;
          if (decision.recordStreamEnd) {
            await tx.query(
              `INSERT INTO ${tables.streamEnds} (session, request, slot, outcome)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (session, request, slot) DO NOTHING`,
              [candidate.session, candidate.request, slot, decision.recordStreamEnd],
            );
          }
          if (decision.advanceLiveVersion) {
            bumpedSessions.add(candidate.session);
          }
        } else {
          casSkipped += 1;
        }
      } else {
        if (decision.protectedKind === 'interrupted') protectedInterrupted += 1;
        else protectedActive += 1;
        if (decision.dangling && dangling.length < LIVE_MAX_DANGLING_REPORT) {
          dangling.push({
            session: candidate.session,
            request: candidate.request,
            message: candidate.message,
            at: candidate.at,
            interrupted: candidate.interrupted,
            hasSource: Boolean(candidate.source),
          });
        }
      }
    }

    if (!hasMore) hasMore = moreInTable;
    for (const sessionId of bumpedSessions) {
      await tx.query(
        `INSERT INTO ${tables.liveVersions} (session, sequence) VALUES ($1, 1)
         ON CONFLICT (session) DO UPDATE SET sequence = ${tables.liveVersions}.sequence + 1`,
        [sessionId],
      );
    }

    if (hasMore && nextCursor) {
      await tx.query(
        `INSERT INTO ${tables.settings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [LIVE_CURSOR_SETTING_KEY, JSON.stringify(nextCursor)],
      );
    } else {
      await tx.query(`DELETE FROM ${tables.settings} WHERE key = $1`, [LIVE_CURSOR_SETTING_KEY]);
      nextCursor = undefined;
    }
  });

  return {
    examined,
    deleted,
    casSkipped,
    protectedActive,
    protectedInterrupted,
    dangling,
    hasMore,
    durationMs: Number((performance.now() - started).toFixed(2)),
    ...(nextCursor && { nextCursor }),
  };
}
