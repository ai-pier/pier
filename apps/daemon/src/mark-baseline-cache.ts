import { LRUCache } from 'lru-cache';
import type { DatabaseSync } from 'node:sqlite';
import {
  estimateMarkRowBytes,
  STAGE1_DAEMON_MEMORY_BUDGETS,
} from './observation-budget/memory-budget.ts';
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
/** Hard backstop for total persisted mark bytes; oldest stale sessions are reaped first. */
export const MARK_TOTAL_HARD_CAP_BYTES = 64 * 1024 * 1024;
export const MARK_MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;

export const MARK_BASELINE_MAX_SESSIONS = 32;
/** Total cached mark rows across all sessions in memory; bounds RSS for large transcripts. */
export const MARK_BASELINE_MAX_TOTAL_ROWS = 100_000;
/** Total cached mark bytes across all sessions in memory (Stage-1 budget: 24 MiB). */
export const MARK_BASELINE_MAX_TOTAL_BYTES = STAGE1_DAEMON_MEMORY_BUDGETS.marksBaselineBytes;

interface CachedSessionMarks {
  rows: Map<string, StoredMarkRow>;
  bytes: number;
}

function estimateMarksMapBytes(marks: ReadonlyMap<string, StoredMarkRow>): number {
  let bytes = 0;
  for (const row of marks.values()) {
    bytes += estimateMarkRowBytes(row);
  }
  return Math.max(1, bytes);
}

/**
 * In-memory baseline of `marks` rows per session, bounded by BOTH row count
 * (`maxTotalRows`) and estimated UTF-16 heap bytes (`maxTotalBytes`).
 */
export class MarkBaselineCache {
  readonly maxTotalRows: number;
  readonly maxTotalBytes: number;
  private readonly sessions: LRUCache<string, CachedSessionMarks>;
  private readonly oversized = new Set<string>();
  private cachedRows = 0;
  private cachedBytes = 0;

  constructor(
    options: { maxSessions?: number; maxTotalRows?: number; maxTotalBytes?: number } = {},
  ) {
    this.maxTotalRows = options.maxTotalRows ?? MARK_BASELINE_MAX_TOTAL_ROWS;
    this.maxTotalBytes = options.maxTotalBytes ?? MARK_BASELINE_MAX_TOTAL_BYTES;
    this.sessions = new LRUCache<string, CachedSessionMarks>({
      max: options.maxSessions ?? MARK_BASELINE_MAX_SESSIONS,
      maxSize: this.maxTotalBytes,
      sizeCalculation: (entry) => entry.bytes,
      dispose: (entry) => {
        this.cachedRows = Math.max(0, this.cachedRows - entry.rows.size);
        this.cachedBytes = Math.max(0, this.cachedBytes - entry.bytes);
      },
    });
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get totalRows(): number {
    let total = 0;
    for (const entry of this.sessions.values()) total += entry.rows.size;
    return total;
  }

  get totalBytes(): number {
    return this.cachedBytes;
  }

  isOversized(sessionId: string): boolean {
    return this.oversized.has(sessionId);
  }

  markOversized(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.oversized.add(sessionId);
  }

  get(sessionId: string): Map<string, StoredMarkRow> | undefined {
    return this.sessions.get(sessionId)?.rows;
  }

  set(sessionId: string, marks: Map<string, StoredMarkRow>): void {
    const bytes = estimateMarksMapBytes(marks);
    if (marks.size > this.maxTotalRows || bytes > this.maxTotalBytes) {
      this.markOversized(sessionId);
      return;
    }
    this.oversized.delete(sessionId);
    this.sessions.delete(sessionId);
    this.cachedRows += marks.size;
    this.cachedBytes += bytes;
    this.sessions.set(sessionId, { rows: marks, bytes });
    while (this.totalRows > this.maxTotalRows && this.sessions.size > 1) {
      // Evict least-recently-used entry (oldest key in LRUCache iteration).
      const oldestKey = [...this.sessions.keys()].at(-1);
      if (!oldestKey || oldestKey === sessionId) break;
      this.sessions.delete(oldestKey);
    }
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.oversized.delete(sessionId);
  }

  deletePrefix(prefix: string): void {
    for (const sessionId of [...this.sessions.keys()]) {
      if (sessionId.startsWith(prefix)) this.sessions.delete(sessionId);
    }
    for (const sessionId of [...this.oversized]) {
      if (sessionId.startsWith(prefix)) this.oversized.delete(sessionId);
    }
  }

  clear(): void {
    this.sessions.clear();
    this.oversized.clear();
    this.cachedRows = 0;
    this.cachedBytes = 0;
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
  /** Hard byte ceiling for total persisted mark rows (dual rows+bytes retention). */
  hardCapBytes?: number;
}

export interface MarkPruneResult {
  deletedMarks: number;
  deletedBytes?: number;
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
  bytes: number;
}

const SQLITE_MARK_ROW_BYTES_EXPR =
  'SUM(LENGTH(m.session) + LENGTH(m.id) + LENGTH(m.digest) + COALESCE(LENGTH(m.status), 0) + COALESCE(LENGTH(m.turn_id), 0) + 64)';

/**
 * Selects the sessions whose reconstructible mark baselines should be reaped.
 * Enforces 14-day TTL, orphan removal, and dual row-count + byte-size hard caps.
 */
export function planMarkPrune(db: DatabaseSync, options: MarkPruneOptions = {}): MarkPrunePlan {
  const retentionMs = options.retentionMs ?? MARK_RETENTION_MS;
  const hardCap = options.hardCap ?? MARK_TOTAL_HARD_CAP;
  const hardCapBytes = options.hardCapBytes ?? MARK_TOTAL_HARD_CAP_BYTES;
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const sessions = new Set<string>();
  let orphanSessions = 0;

  const expired = db
    .prepare(
      `SELECT m.session AS session, COUNT(*) AS n, ${SQLITE_MARK_ROW_BYTES_EXPR} AS bytes
         FROM marks m
         JOIN local_catalog l ON l.id = m.session
        WHERE julianday(json_extract(l.payload, '$.updatedAt')) < julianday(?)
        GROUP BY m.session`,
    )
    .all(cutoff) as unknown as SessionMarkCount[];
  const totals = db
    .prepare(`SELECT COUNT(*) AS c, COALESCE(${SQLITE_MARK_ROW_BYTES_EXPR}, 0) AS b FROM marks m`)
    .get() as { c?: number; b?: number } | undefined;
  let remaining = Number(totals?.c ?? 0);
  let remainingBytes = Number(totals?.b ?? 0);
  for (const row of expired) {
    sessions.add(row.session);
    remaining -= Number(row.n);
    remainingBytes -= Number(row.bytes ?? 0);
  }

  const orphans = db
    .prepare(
      `SELECT m.session AS session, COUNT(*) AS n, ${SQLITE_MARK_ROW_BYTES_EXPR} AS bytes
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
    remainingBytes -= Number(row.bytes ?? 0);
  }

  if (remaining > hardCap || remainingBytes > hardCapBytes) {
    const candidates = db
      .prepare(
        `SELECT m.session AS session, COUNT(*) AS n, ${SQLITE_MARK_ROW_BYTES_EXPR} AS bytes,
                COALESCE(julianday(json_extract(l.payload, '$.updatedAt')), 9999999.0) AS age
           FROM marks m
           LEFT JOIN local_catalog l ON l.id = m.session
          GROUP BY m.session
          ORDER BY age ASC, bytes DESC, n DESC`,
      )
      .all() as unknown as Array<SessionMarkCount & { age: number }>;
    for (const row of candidates) {
      if (remaining <= hardCap && remainingBytes <= hardCapBytes) break;
      if (sessions.has(row.session)) continue;
      sessions.add(row.session);
      remaining -= Number(row.n);
      remainingBytes -= Number(row.bytes ?? 0);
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
  bytes: number;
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
  const hardCapBytes = options.hardCapBytes ?? MARK_TOTAL_HARD_CAP_BYTES;
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - retentionMs).toISOString();
  const cutoffJulian = Number(
    (db.prepare('SELECT julianday(?) AS jd').get(cutoff) as { jd: number }).jd,
  );
  const yieldToEventLoop =
    options.yieldToEventLoop ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const result: MarkPruneResult = {
    deletedMarks: 0,
    deletedBytes: 0,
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
    `SELECT m.session AS session, COUNT(*) AS n, ${SQLITE_MARK_ROW_BYTES_EXPR} AS bytes
       FROM marks m
      WHERE m.session > ?
      GROUP BY m.session
      ORDER BY m.session
      LIMIT ?`,
  );

  const reaped = new Set<string>();
  const retained: MarkSessionClassification[] = [];
  let totalRows = 0;
  let totalBytes = 0;

  const reapSession = async (
    session: string,
    orphan: boolean,
    estimatedBytes: number,
  ): Promise<{ deleted: number; deletedBytes: number }> => {
    if (reaped.has(session)) return { deleted: 0, deletedBytes: 0 };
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
      if (options.shouldStop?.()) return { deleted, deletedBytes: estimatedBytes };
    }

    const bytesRemoved = deleted > 0 ? estimatedBytes : 0;
    result.deletedBytes = (result.deletedBytes ?? 0) + bytesRemoved;
    // A concurrent observe may have cleared the one-shot flag after the early
    // write; restore it after the final batch so the emptied baseline rebuilds.
    flagResync.run(session);
    options.onSessionPruned?.(session);
    result.prunedSessions.push(session);
    if (orphan) result.orphanSessions += 1;
    await yieldToEventLoop();
    if (options.shouldStop?.()) return { deleted, deletedBytes: bytesRemoved };
    return { deleted, deletedBytes: bytesRemoved };
  };

  let cursor = '';
  for (;;) {
    const page = pageSessions.all(cursor, sessionPageSize) as unknown as {
      session: string;
      n: number;
      bytes: number;
    }[];
    if (page.length === 0) break;
    for (const row of page) {
      const rowCount = Number(row.n);
      const rowBytes = Number(row.bytes ?? 0);
      totalRows += rowCount;
      totalBytes += rowBytes;
      const age = ageBySession.get(row.session);
      const expired = age !== undefined && age !== null && age < cutoffJulian;
      if (expired) {
        // TTL takes precedence over orphan counting, matching planMarkPrune.
        await reapSession(row.session, false, rowBytes);
      } else if (!observedSessions.has(row.session)) {
        await reapSession(row.session, true, rowBytes);
      } else {
        retained.push({
          session: row.session,
          n: rowCount,
          bytes: rowBytes,
          age: age ?? 9999999.0,
        });
      }
      if (options.shouldStop?.()) return result;
    }
    cursor = page[page.length - 1]!.session;
    await yieldToEventLoop();
    if (options.shouldStop?.()) return result;
  }

  // Dual hard-cap backstop (rows + bytes): oldest catalog activity first
  // (age-less sessions sort last), then largest session on an age tie.
  let remaining = totalRows - result.deletedMarks;
  let remainingBytes = totalBytes - (result.deletedBytes ?? 0);
  if (remaining > hardCap || remainingBytes > hardCapBytes) {
    retained.sort((a, b) => a.age - b.age || b.bytes - a.bytes || b.n - a.n);
    for (const candidate of retained) {
      if (remaining <= hardCap && remainingBytes <= hardCapBytes) break;
      const { deleted, deletedBytes } = await reapSession(
        candidate.session,
        false,
        candidate.bytes,
      );
      remaining -= deleted;
      remainingBytes -= deletedBytes;
      if (options.shouldStop?.()) return result;
    }
  }

  return result;
}
