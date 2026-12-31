import type { DatabaseSync } from 'node:sqlite';
import { isWorkingActivityState } from '../event-logic.ts';
import { messageSlot } from '../stream-order.ts';

export const LIVE_RETENTION_MAX_ROWS_PER_ROUND = 256;
export const LIVE_RETENTION_MAX_BUDGET_MS = 5;
export const LIVE_ORPHAN_GRACE_MS = 10 * 60 * 1000;
export const LIVE_COMPLETED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const LIVE_INTERRUPTED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const LIVE_DANGLING_AGE_MS = 24 * 60 * 60 * 1000;
export const LIVE_MAX_DANGLING_REPORT = 256;
export const LIVE_CURSOR_SETTING_KEY = 'live_retention_cursor';

export interface LiveRetentionCursor {
  session: string;
  request: string;
  message: string;
}

export interface LiveRetentionOptions {
  nowMs?: number;
  maxRowsPerRound?: number;
  maxBudgetMs?: number;
  orphanGraceMs?: number;
  completedRetentionMs?: number;
  interruptedRetentionMs?: number;
  danglingAgeMs?: number;
  cursor?: LiveRetentionCursor;
}

export interface DanglingLiveRecord {
  session: string;
  request: string;
  message: string;
  at: string;
  interrupted: boolean;
  hasSource: boolean;
}

export interface LiveRetentionSweepResult {
  examined: number;
  deleted: number;
  casSkipped: number;
  protectedActive: number;
  protectedInterrupted: number;
  dangling: DanglingLiveRecord[];
  hasMore: boolean;
  durationMs: number;
  nextCursor?: LiveRetentionCursor;
}

export interface CandidateLiveRow {
  session: string;
  request: string;
  message: string;
  source: string | null;
  at: string;
  interrupted: boolean;
  hasObserved: boolean;
  hasCatalog: boolean;
  observedState: string | null;
  hasMarkForSource: boolean;
  streamEndOutcome: string | null;
}

type LiveRetentionDecision =
  | {
      action: 'reclaim';
      recordStreamEnd?: 'completed' | 'interrupted';
      advanceLiveVersion: boolean;
    }
  | {
      action: 'keep';
      protectedKind: 'active' | 'interrupted';
      dangling: boolean;
    };

function parseTimestampMs(raw: string): number | undefined {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

export function classifyLiveMessageRetention(
  row: CandidateLiveRow,
  opts: {
    nowMs: number;
    orphanGraceMs: number;
    completedRetentionMs: number;
    interruptedRetentionMs: number;
    danglingAgeMs: number;
  },
): LiveRetentionDecision {
  const rowMs = parseTimestampMs(row.at);
  const ageMs = rowMs !== undefined ? Math.max(0, opts.nowMs - rowMs) : 0;
  const working = isWorkingActivityState(row.observedState ?? undefined);

  // 1. Deleted/orphan session absent from both `observed` and `local_catalog` past grace window.
  if (!row.hasObserved && !row.hasCatalog && ageMs >= opts.orphanGraceMs) {
    return { action: 'reclaim', advanceLiveVersion: false };
  }

  // 2. Hard native transcript coverage proof: `source` already recorded in `marks`.
  if (row.source && row.hasMarkForSource) {
    return { action: 'reclaim', recordStreamEnd: 'completed', advanceLiveVersion: true };
  }

  // 3. Explicit terminal stream outcome (`completed` or `failed`), never reclaiming unconfirmed interrupts here.
  if (row.streamEndOutcome === 'completed' || row.streamEndOutcome === 'failed') {
    return { action: 'reclaim', advanceLiveVersion: true };
  }

  // 4. Completed native source row past retention policy while session is not actively working.
  if (row.source && !working && ageMs >= opts.completedRetentionMs) {
    return { action: 'reclaim', recordStreamEnd: 'completed', advanceLiveVersion: true };
  }

  // 5. Unconfirmed interrupted stream (`interrupted=true, source=null`):
  //    protected within retention window to keep visible interrupted output & diagnostics.
  if (row.interrupted && !row.source) {
    if (!working && ageMs >= opts.interruptedRetentionMs) {
      return { action: 'reclaim', recordStreamEnd: 'interrupted', advanceLiveVersion: true };
    }
    return {
      action: 'keep',
      protectedKind: 'interrupted',
      dangling: ageMs >= opts.danglingAgeMs,
    };
  }

  // 6. Active delivery (`source=null, interrupted=false`) or recent unconfirmed completed source: zero false deletes.
  return {
    action: 'keep',
    protectedKind: 'active',
    dangling: ageMs >= opts.danglingAgeMs,
  };
}

export function parseSavedCursor(raw: string | undefined): LiveRetentionCursor | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<LiveRetentionCursor>;
    if (
      parsed &&
      typeof parsed.session === 'string' &&
      typeof parsed.request === 'string' &&
      typeof parsed.message === 'string'
    ) {
      return { session: parsed.session, request: parsed.request, message: parsed.message };
    }
  } catch (error) {
    console.warn(
      'pier.live_messages.cursor_corrupt',
      error instanceof Error ? error.name : 'unknown',
    );
    return undefined;
  }
  return undefined;
}

export function resolveSweepLimits(options: LiveRetentionOptions) {
  return {
    nowMs: options.nowMs ?? Date.now(),
    maxRowsPerRound: Math.max(
      1,
      Math.min(
        LIVE_RETENTION_MAX_ROWS_PER_ROUND,
        Math.trunc(options.maxRowsPerRound ?? LIVE_RETENTION_MAX_ROWS_PER_ROUND),
      ),
    ),
    maxBudgetMs: Math.max(
      0.5,
      Math.min(LIVE_RETENTION_MAX_BUDGET_MS, options.maxBudgetMs ?? LIVE_RETENTION_MAX_BUDGET_MS),
    ),
    orphanGraceMs: Math.max(0, options.orphanGraceMs ?? LIVE_ORPHAN_GRACE_MS),
    completedRetentionMs: Math.max(0, options.completedRetentionMs ?? LIVE_COMPLETED_RETENTION_MS),
    interruptedRetentionMs: Math.max(
      0,
      options.interruptedRetentionMs ?? LIVE_INTERRUPTED_RETENTION_MS,
    ),
    danglingAgeMs: Math.max(0, options.danglingAgeMs ?? LIVE_DANGLING_AGE_MS),
  };
}

/**
 * Bounded (<= 256 rows/round, <= 5ms), keyset-paginated CAS cleanup of `live_messages` in SQLite.
 * Writes `stream_ends` + advances `live_versions` atomically inside the same short transaction.
 */
export function sweepSqliteLiveMessages(
  db: DatabaseSync,
  options: LiveRetentionOptions = {},
): LiveRetentionSweepResult {
  const started = performance.now();
  const cfg = resolveSweepLimits(options);
  const dangling: DanglingLiveRecord[] = [];
  let examined = 0;
  let deleted = 0;
  let casSkipped = 0;
  let protectedActive = 0;
  let protectedInterrupted = 0;
  let hasMore = false;
  let nextCursor: LiveRetentionCursor | undefined;

  const savedCursorRow = db
    .prepare('SELECT value FROM event_settings WHERE key = ?')
    .get(LIVE_CURSOR_SETTING_KEY) as { value?: string } | undefined;
  const cursor = options.cursor ?? parseSavedCursor(savedCursorRow?.value);

  const fetchCandidates = cursor
    ? (db
        .prepare(
          `SELECT lm.session, lm.request, lm.message, lm.source, lm.at, lm.interrupted,
                  o.state AS observed_state,
                  (o.id IS NOT NULL) AS has_observed,
                  (c.id IS NOT NULL) AS has_catalog,
                  (lm.source IS NOT NULL AND EXISTS (
                    SELECT 1 FROM marks m WHERE m.session = lm.session AND m.id = lm.source
                  )) AS has_mark_for_source
             FROM live_messages lm
             LEFT JOIN observed o ON o.id = lm.session
             LEFT JOIN local_catalog c ON c.id = lm.session
            WHERE (lm.session, lm.request, lm.message) > (?, ?, ?)
            ORDER BY lm.session ASC, lm.request ASC, lm.message ASC
            LIMIT ?`,
        )
        .all(cursor.session, cursor.request, cursor.message, cfg.maxRowsPerRound + 1) as Array<{
        session: string;
        request: string;
        message: string;
        source: string | null;
        at: string;
        interrupted: number;
        observed_state: string | null;
        has_observed: number;
        has_catalog: number;
        has_mark_for_source: number;
      }>)
    : (db
        .prepare(
          `SELECT lm.session, lm.request, lm.message, lm.source, lm.at, lm.interrupted,
                  o.state AS observed_state,
                  (o.id IS NOT NULL) AS has_observed,
                  (c.id IS NOT NULL) AS has_catalog,
                  (lm.source IS NOT NULL AND EXISTS (
                    SELECT 1 FROM marks m WHERE m.session = lm.session AND m.id = lm.source
                  )) AS has_mark_for_source
             FROM live_messages lm
             LEFT JOIN observed o ON o.id = lm.session
             LEFT JOIN local_catalog c ON c.id = lm.session
            ORDER BY lm.session ASC, lm.request ASC, lm.message ASC
            LIMIT ?`,
        )
        .all(cfg.maxRowsPerRound + 1) as Array<{
        session: string;
        request: string;
        message: string;
        source: string | null;
        at: string;
        interrupted: number;
        observed_state: string | null;
        has_observed: number;
        has_catalog: number;
        has_mark_for_source: number;
      }>);

  const selectStreamEnd = db.prepare(
    `SELECT outcome FROM stream_ends
      WHERE session = ? AND request = ? AND slot IN (?, 'request')
      ORDER BY (slot = 'request') ASC LIMIT 1`,
  );
  const deleteCas = db.prepare(
    `DELETE FROM live_messages
      WHERE session = ? AND request = ? AND message = ? AND at = ?
        AND ((source IS NULL AND ? IS NULL) OR source = ?)
        AND interrupted = ?`,
  );
  const insertStreamEnd = db.prepare(
    `INSERT INTO stream_ends(session, request, slot, outcome)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(session, request, slot) DO NOTHING`,
  );
  const bumpLiveVersion = db.prepare(
    `INSERT INTO live_versions(session, sequence) VALUES (?, 1)
     ON CONFLICT(session) DO UPDATE SET sequence = sequence + 1`,
  );

  const pageRows = fetchCandidates.slice(0, cfg.maxRowsPerRound);
  const moreInTable = fetchCandidates.length > cfg.maxRowsPerRound;

  const toDelete: Array<{
    row: CandidateLiveRow;
    recordStreamEnd?: 'completed' | 'interrupted';
    advanceLiveVersion: boolean;
  }> = [];

  for (let i = 0; i < pageRows.length; i += 1) {
    if (i > 0 && performance.now() - started >= cfg.maxBudgetMs) {
      hasMore = true;
      break;
    }
    const raw = pageRows[i]!;
    examined += 1;
    nextCursor = {
      session: String(raw.session),
      request: String(raw.request),
      message: String(raw.message),
    };
    const slot = messageSlot(String(raw.message));
    const endRow = selectStreamEnd.get(raw.session, raw.request, slot) as
      | { outcome?: string }
      | undefined;
    const candidate: CandidateLiveRow = {
      session: String(raw.session),
      request: String(raw.request),
      message: String(raw.message),
      source: raw.source == null ? null : String(raw.source),
      at: String(raw.at),
      interrupted: Boolean(raw.interrupted),
      hasObserved: Boolean(raw.has_observed),
      hasCatalog: Boolean(raw.has_catalog),
      observedState: raw.observed_state == null ? null : String(raw.observed_state),
      hasMarkForSource: Boolean(raw.has_mark_for_source),
      streamEndOutcome: endRow?.outcome ?? null,
    };
    const decision = classifyLiveMessageRetention(candidate, cfg);
    if (decision.action === 'reclaim') {
      toDelete.push({
        row: candidate,
        recordStreamEnd: decision.recordStreamEnd,
        advanceLiveVersion: decision.advanceLiveVersion,
      });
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

  db.exec('BEGIN IMMEDIATE');
  try {
    const bumpedSessions = new Set<string>();
    for (const item of toDelete) {
      const { row } = item;
      const changes = Number(
        deleteCas.run(
          row.session,
          row.request,
          row.message,
          row.at,
          row.source,
          row.source,
          row.interrupted ? 1 : 0,
        ).changes,
      );
      if (changes > 0) {
        deleted += changes;
        if (item.recordStreamEnd) {
          insertStreamEnd.run(
            row.session,
            row.request,
            messageSlot(row.message),
            item.recordStreamEnd,
          );
        }
        if (item.advanceLiveVersion) {
          bumpedSessions.add(row.session);
        }
      } else {
        casSkipped += 1;
      }
    }
    for (const sessionId of bumpedSessions) {
      bumpLiveVersion.run(sessionId);
    }
    if (hasMore && nextCursor) {
      db.prepare(
        'INSERT INTO event_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ).run(LIVE_CURSOR_SETTING_KEY, JSON.stringify(nextCursor));
    } else {
      db.prepare('DELETE FROM event_settings WHERE key = ?').run(LIVE_CURSOR_SETTING_KEY);
      nextCursor = undefined;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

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
