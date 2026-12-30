import { LRUCache } from 'lru-cache';
import type { DatabaseSync } from 'node:sqlite';
import { eventHash } from './storage/event-logic.ts';

export interface StoredMarkRow {
  id: string;
  digest: string;
  status: string | null;
  turn_id: string | null;
}

/**
 * Digests explicitly primed from an authoritative producing boundary (the
 * runtime broker computing from live fields immediately before IPC
 * serialization) and attached to the freshly deserialized transient message
 * objects on the Hub side.
 *
 * Unprimed objects are NEVER memoized by identity because adapters may reuse
 * and mutate message objects in place (`text`, `phase`, `presentation.status`).
 */
const primedDigestByMessage = new WeakMap<object, string>();

/** Computes the exact SHA-256 digest directly from a message's current live fields. */
export function computeMessageDigest(message: unknown): string {
  return eventHash(message);
}

/**
 * Returns a primed IPC digest when present on a freshly deserialized message
 * object, otherwise computes a fresh digest directly from live fields.
 */
export function digestMessage(message: unknown): string {
  if (message !== null && typeof message === 'object') {
    const primed = primedDigestByMessage.get(message);
    if (primed !== undefined) return primed;
  }
  return computeMessageDigest(message);
}

/**
 * Associates an authoritative digest computed on the producing side (e.g. the
 * runtime broker before IPC serialization) with a freshly deserialized message
 * object so the observer avoids redundant JSON.stringify + SHA-256 passes.
 */
export function primeMessageDigest(message: unknown, digest: string): void {
  if (message !== null && typeof message === 'object' && digest) {
    primedDigestByMessage.set(message, digest);
  }
}

/**
 * Retention for the mark diff baseline. Marks are a reconstructible live-diff
 * cache (the native transcript is authoritative); they must not grow without
 * bound across hundreds of finished sessions. Sessions idle longer than this
 * are reaped by the maintenance sweep and flag a one-shot coarse resync so a
 * reopened session never replays thousands of synthetic `message.added` events.
 */
export const MARK_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** Hard backstop for total mark rows; oldest stale sessions are reaped first. */
export const MARK_TOTAL_HARD_CAP = 250_000;
export const MARK_MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

export const MARK_BASELINE_MAX_SESSIONS = 32;
/** Total cached mark rows across all sessions in memory; bounds RSS for large transcripts. */
export const MARK_BASELINE_MAX_TOTAL_ROWS = 100_000;

/**
 * In-memory baseline of `marks` rows per session.
 *
 * The hot observation path re-diffs every message against the session's mark
 * rows; loading tens of thousands of rows from SQLite on every scan dominated
 * that path. The cache stores the full session map once and is kept current by
 * write-through mutations; session-wide deletes evict the entry.
 */
export class MarkBaselineCache {
  readonly maxTotalRows: number;
  private readonly sessions: LRUCache<string, Map<string, StoredMarkRow>>;
  private readonly oversized = new Set<string>();

  constructor(options: { maxSessions?: number; maxTotalRows?: number } = {}) {
    this.maxTotalRows = options.maxTotalRows ?? MARK_BASELINE_MAX_TOTAL_ROWS;
    this.sessions = new LRUCache<string, Map<string, StoredMarkRow>>({
      max: options.maxSessions ?? MARK_BASELINE_MAX_SESSIONS,
      maxSize: this.maxTotalRows,
      sizeCalculation: (marks) => Math.max(1, marks.size),
    });
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get totalRows(): number {
    let total = 0;
    for (const marks of this.sessions.values()) total += marks.size;
    return total;
  }

  isOversized(sessionId: string): boolean {
    return this.oversized.has(sessionId);
  }

  markOversized(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.oversized.add(sessionId);
  }

  get(sessionId: string): Map<string, StoredMarkRow> | undefined {
    return this.sessions.get(sessionId);
  }

  set(sessionId: string, marks: Map<string, StoredMarkRow>): void {
    if (marks.size > this.maxTotalRows) {
      this.markOversized(sessionId);
      return;
    }
    this.oversized.delete(sessionId);
    this.sessions.set(sessionId, marks);
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.oversized.delete(sessionId);
  }

  deletePrefix(prefix: string): void {
    for (const sessionId of this.sessions.keys()) {
      if (sessionId.startsWith(prefix)) this.sessions.delete(sessionId);
    }
    for (const sessionId of this.oversized) {
      if (sessionId.startsWith(prefix)) this.oversized.delete(sessionId);
    }
  }

  clear(): void {
    this.sessions.clear();
    this.oversized.clear();
  }
}

/**
 * Reproduces the history-subset predicate used by the baseline SELECT:
 * `turn_id IS NULL OR turn_id IN (readTurns) OR turn_id NOT IN (coverageIds)`.
 */
export function markInHistoryScope(
  mark: StoredMarkRow,
  readTurnIds: ReadonlySet<string>,
  coverageTurnIds: ReadonlySet<string>,
): boolean {
  const turnId = mark.turn_id;
  return turnId === null || readTurnIds.has(turnId) || !coverageTurnIds.has(turnId);
}

export interface MarkPruneOptions {
  now?: number;
  retentionMs?: number;
  hardCap?: number;
}

export interface MarkPruneResult {
  deletedMarks: number;
  /** Sessions whose marks were removed; the caller must evict their baseline maps. */
  prunedSessions: string[];
  /** Sessions removed because they have no observed row. */
  orphanSessions: number;
}

export interface MarkPrunePlan {
  sessions: string[];
  orphanSessions: number;
}

interface SessionMarkCount {
  session: string;
  n: number;
}

/**
 * Selects the sessions whose reconstructible mark baselines should be reaped.
 * Age is taken from `local_catalog.payload$.updatedAt` because the events table
 * is truncated to the newest 20k rows and cannot date a long-lived session.
 * Sessions without a parseable age are never TTL-reaped.
 *
 * Read-only; the caller decides transaction boundaries. The hard-cap backstop
 * only fires when retention + orphan removal still leave more than `hardCap`
 * rows, and reaps oldest catalog activity first (age-less sessions sort last).
 */
export function planMarkPrune(db: DatabaseSync, options: MarkPruneOptions = {}): MarkPrunePlan {
  const retentionMs = options.retentionMs ?? MARK_RETENTION_MS;
  const hardCap = options.hardCap ?? MARK_TOTAL_HARD_CAP;
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const sessions = new Set<string>();
  let orphanSessions = 0;

  const expired = db
    .prepare(
      `SELECT m.session AS session, COUNT(*) AS n
         FROM marks m
         JOIN local_catalog l ON l.id = m.session
        WHERE julianday(json_extract(l.payload, '$.updatedAt')) < julianday(?)
        GROUP BY m.session`,
    )
    .all(cutoff) as unknown as SessionMarkCount[];
  let remaining = Number(db.prepare('SELECT COUNT(*) AS c FROM marks').get()?.c ?? 0);
  for (const row of expired) {
    sessions.add(row.session);
    remaining -= row.n;
  }

  const orphans = db
    .prepare(
      `SELECT m.session AS session, COUNT(*) AS n
         FROM marks m
         LEFT JOIN observed o ON o.id = m.session
        WHERE o.id IS NULL
        GROUP BY m.session`,
    )
    .all() as unknown as SessionMarkCount[];
  for (const row of orphans) {
    if (sessions.has(row.session)) continue;
    sessions.add(row.session);
    orphanSessions += 1;
    remaining -= Number(row.n);
  }

  if (remaining > hardCap) {
    const candidates = db
      .prepare(
        `SELECT m.session AS session, COUNT(*) AS n,
                COALESCE(julianday(json_extract(l.payload, '$.updatedAt')), 9999999.0) AS age
           FROM marks m
           LEFT JOIN local_catalog l ON l.id = m.session
          GROUP BY m.session
          ORDER BY age ASC, n DESC`,
      )
      .all() as unknown as Array<SessionMarkCount & { age: number }>;
    for (const row of candidates) {
      if (remaining <= hardCap) break;
      if (sessions.has(row.session)) continue;
      sessions.add(row.session);
      remaining -= row.n;
    }
  }

  return { sessions: [...sessions], orphanSessions };
}

/**
 * Reaps the planned sessions in one atomic transaction. Every reaped session
 * that still has an `observed` row is flagged `marks_resync` so its next
 * observation performs one coarse transcript reload instead of replaying
 * thousands of synthetic `message.added` events.
 */
export function pruneMarks(db: DatabaseSync, options: MarkPruneOptions = {}): MarkPruneResult {
  const result: MarkPruneResult = { deletedMarks: 0, prunedSessions: [], orphanSessions: 0 };

  db.exec('BEGIN IMMEDIATE');
  try {
    const plan = planMarkPrune(db, options);
    result.orphanSessions = plan.orphanSessions;
    const deleteMarks = db.prepare('DELETE FROM marks WHERE session=?');
    const flagResync = db.prepare(
      'UPDATE observed SET marks_resync=1 WHERE id=? AND COALESCE(marks_resync,0)=0',
    );
    for (const session of plan.sessions) {
      const changes = Number(deleteMarks.run(session).changes);
      result.deletedMarks += changes;
      flagResync.run(session);
      result.prunedSessions.push(session);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

export interface ChunkedMarkPruneOptions extends MarkPruneOptions {
  /** Rows removed by each synchronous DELETE statement before yielding. */
  batchRows?: number;
  /** Distinct sessions classified per keyset page before yielding. */
  sessionPageSize?: number;
  /** Called before the first delete and again after the session is fully reaped. */
  onSessionPruned?: (session: string) => void;
  /** Yield hook; defaults to a macrotask so other event-loop work runs. */
  yieldToEventLoop?: () => Promise<void>;
  /** Returns true when shutdown or another owner requests a graceful stop. */
  shouldStop?: () => boolean;
}

interface MarkSessionClassification {
  session: string;
  n: number;
  /** Julian day of catalog activity, or the sort-sentinel for age-less rows. */
  age: number;
}

/**
 * Event-loop-friendly sweep for a database carrying a large legacy backlog.
 *
 * Selection is a keyset-paged walk over the `(session,id)` index instead of the
 * aggregate GROUP BY scans in {@link planMarkPrune}: every statement stays
 * proportional to one page of sessions (measured under 40ms even for an
 * 88k-row session), and the loop yields between row batches, sessions and
 * pages. A multi-hundred-thousand-row convergence cannot block the daemon for
 * seconds. The small `local_catalog`/`observed` rosters are loaded once.
 *
 * The selection may race with live writes; the per-session `marks_resync` flag
 * is the correctness boundary that guarantees a coarse rebuild if a session
 * becomes active mid-sweep.
 */
export async function pruneMarksChunked(
  db: DatabaseSync,
  options: ChunkedMarkPruneOptions = {},
): Promise<MarkPruneResult> {
  const batchRows = options.batchRows ?? 4000;
  const sessionPageSize = options.sessionPageSize ?? 32;
  const retentionMs = options.retentionMs ?? MARK_RETENTION_MS;
  const hardCap = options.hardCap ?? MARK_TOTAL_HARD_CAP;
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const cutoffJulian = Number(
    (db.prepare('SELECT julianday(?) AS jd').get(cutoff) as { jd: number }).jd,
  );
  const yieldToEventLoop =
    options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const result: MarkPruneResult = {
    deletedMarks: 0,
    prunedSessions: [],
    orphanSessions: 0,
  };

  // Session rosters are proportional to session count, never mark rows. A
  // catalog row with an unparseable age maps to null and is never TTL-reaped.
  const ageBySession = new Map<string, number | null>();
  for (const row of db
    .prepare(
      `SELECT id AS id, julianday(json_extract(payload, '$.updatedAt')) AS jd
         FROM local_catalog`,
    )
    .all() as unknown as { id: string; jd: number | null }[]) {
    ageBySession.set(row.id, row.jd === null ? null : Number(row.jd));
  }
  const observedSessions = new Set<string>(
    (db.prepare('SELECT id AS id FROM observed').all() as unknown as { id: string }[]).map(
      (row) => row.id,
    ),
  );

  const deleteBatch = db.prepare(
    `DELETE FROM marks
      WHERE rowid IN (SELECT rowid FROM marks WHERE session=? LIMIT ?)`,
  );
  const flagResync = db.prepare(
    'UPDATE observed SET marks_resync=1 WHERE id=? AND COALESCE(marks_resync,0)=0',
  );
  const pageSessions = db.prepare(
    `SELECT session AS session, COUNT(*) AS n
       FROM marks
      WHERE session > ?
      GROUP BY session
      ORDER BY session
      LIMIT ?`,
  );

  const reaped = new Set<string>();
  const retained: MarkSessionClassification[] = [];
  let totalRows = 0;

  const reapSession = async (session: string, orphan: boolean): Promise<number> => {
    if (reaped.has(session)) return 0;
    reaped.add(session);
    // Set the coarse-resync boundary before any batch is visible as committed.
    // The chunked DELETEs autocommit, so an observer between batches must see
    // the flag and suppress granular synthetic events.
    flagResync.run(session);
    options.onSessionPruned?.(session);

    let deleted = 0;
    for (;;) {
      const changes = Number(deleteBatch.run(session, batchRows).changes);
      deleted += changes;
      result.deletedMarks += changes;
      if (changes < batchRows) break;
      await yieldToEventLoop();
      if (options.shouldStop?.()) return deleted;
    }

    // A concurrent observe may have cleared the one-shot flag after the early
    // write; restore it after the final batch so the emptied baseline rebuilds.
    flagResync.run(session);
    options.onSessionPruned?.(session);
    result.prunedSessions.push(session);
    if (orphan) result.orphanSessions += 1;
    await yieldToEventLoop();
    if (options.shouldStop?.()) return deleted;
    return deleted;
  };

  let cursor = '';
  for (;;) {
    const page = pageSessions.all(cursor, sessionPageSize) as unknown as {
      session: string;
      n: number;
    }[];
    if (page.length === 0) break;
    for (const row of page) {
      totalRows += Number(row.n);
      const age = ageBySession.get(row.session);
      const expired = age !== undefined && age !== null && age < cutoffJulian;
      if (expired) {
        // TTL takes precedence over orphan counting, matching planMarkPrune.
        await reapSession(row.session, false);
      } else if (!observedSessions.has(row.session)) {
        await reapSession(row.session, true);
      } else {
        retained.push({ session: row.session, n: Number(row.n), age: age ?? 9999999.0 });
      }
      if (options.shouldStop?.()) return result;
    }
    cursor = page[page.length - 1]!.session;
    await yieldToEventLoop();
    if (options.shouldStop?.()) return result;
  }

  // Hard-cap backstop: oldest catalog activity first (age-less sessions sort
  // last), then largest session on an age tie. Recompute from actual deletions
  // so overlapping TTL/orphan rows are never double-counted.
  let remaining = totalRows - result.deletedMarks;
  if (remaining > hardCap) {
    retained.sort((a, b) => a.age - b.age || b.n - a.n);
    for (const candidate of retained) {
      if (remaining <= hardCap) break;
      const deleted = await reapSession(candidate.session, false);
      remaining -= deleted;
      if (options.shouldStop?.()) return result;
    }
  }

  return result;
}
