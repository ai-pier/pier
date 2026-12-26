import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { escapeFts5Phrase, escapeSqlLike } from './session-search-text.ts';
import type { SessionSearchHit } from './session-search-types.ts';

interface SearchMessageDbRow {
  session_id: string;
  message_id: string;
  role: 'user' | 'assistant';
  created_at: string;
  content: string;
}

const SMALL_VISIBLE_SESSION_LIMIT = 200;
const SHORT_TERM_RECENT_WINDOW = 4_000;

function buildVisibleFilter(
  visibleSessionIds: ReadonlySet<string>,
  column: string,
): { clause: string; params: SQLInputValue[] } {
  if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
    const ids = [...visibleSessionIds];
    return {
      clause: `${column} IN (${ids.map(() => '?').join(', ')})`,
      params: ids,
    };
  }
  return {
    clause: `${column} IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify([...visibleSessionIds])],
  };
}

/**
 * FTS5 trigram + optional short-term LIKE query with deterministic per-session
 * representative selection `(created_at_ms DESC, message_seq DESC, message_id DESC)`.
 */
export function searchSqliteWithFts(
  db: DatabaseSync,
  trigramTerms: readonly string[],
  shortTerms: readonly string[],
  lowerTerms: readonly string[],
  visibleSessionIds: ReadonlySet<string>,
  limit: number,
): SessionSearchHit[] {
  const ftsQuery = trigramTerms.map(escapeFts5Phrase).join(' AND ');
  const visible = buildVisibleFilter(visibleSessionIds, 'm.session_id');
  const whereClauses: string[] = ['search_messages_fts MATCH ?', visible.clause];
  const params: SQLInputValue[] = [ftsQuery, ...visible.params];

  for (const shortTerm of shortTerms) {
    whereClauses.push("LOWER(m.content) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeSqlLike(shortTerm.toLowerCase())}%`);
  }
  params.push(limit);

  const stmt = db.prepare(`
    WITH ranked AS (
      SELECT
        m.session_id,
        m.message_id,
        m.role,
        m.created_at,
        m.created_at_ms,
        m.message_seq,
        m.content,
        s.session_updated_at_ms,
        ROW_NUMBER() OVER (
          PARTITION BY m.session_id
          ORDER BY m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC
        ) AS rn
      FROM search_messages_fts
      JOIN search_messages m ON m.rowid = search_messages_fts.rowid
      JOIN indexed_sessions s ON s.session_id = m.session_id
      WHERE ${whereClauses.join(' AND ')}
    )
    SELECT session_id, message_id, role, created_at, content
    FROM ranked
    WHERE rn = 1
    ORDER BY session_updated_at_ms DESC, created_at_ms DESC, message_seq DESC, message_id DESC
    LIMIT ?
  `);

  const rows = stmt.all(...params) as unknown as SearchMessageDbRow[];
  const hits: SessionSearchHit[] = [];
  for (const row of rows) {
    if (!visibleSessionIds.has(row.session_id)) continue;
    const lowerContent = row.content.toLowerCase();
    if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
    hits.push({
      sessionId: row.session_id,
      messageId: row.message_id,
      role: row.role,
      createdAt: row.created_at,
      content: row.content,
    });
  }
  return hits;
}

/**
 * Bounded short-term (< 3 code points) search ordered identically to PostgreSQL:
 * `(s.session_updated_at_ms DESC, m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC)`
 * BEFORE both the 4,000-row scan budget and the `limit` cutoff (R2-P2-1).
 */
export function searchSqliteShortTermsBounded(
  db: DatabaseSync,
  lowerTerms: readonly string[],
  visibleSessionIds: ReadonlySet<string>,
  limit: number,
): SessionSearchHit[] {
  const hits: SessionSearchHit[] = [];
  const seenSessions = new Set<string>();

  if (visibleSessionIds.size <= SMALL_VISIBLE_SESSION_LIMIT) {
    const visible = buildVisibleFilter(visibleSessionIds, 'm.session_id');
    const stmt = db.prepare(`
      SELECT m.session_id, m.message_id, m.role, m.created_at, m.content
      FROM search_messages m
      JOIN indexed_sessions s ON s.session_id = m.session_id
      WHERE ${visible.clause}
      ORDER BY s.session_updated_at_ms DESC, m.created_at_ms DESC, m.message_seq DESC, m.message_id DESC
      LIMIT ?
    `);
    const iterable = stmt.iterate(
      ...visible.params,
      SHORT_TERM_RECENT_WINDOW,
    ) as unknown as Iterable<SearchMessageDbRow>;
    for (const row of iterable) {
      if (seenSessions.has(row.session_id)) continue;
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      seenSessions.add(row.session_id);
      hits.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  // Large visibility sets (> 200 sessions): walk `indexed_sessions_updated_idx` by
  // `session_updated_at_ms DESC`, scanning each single-session bucket directly along
  // `search_messages_session_order_idx` and merging same-millisecond buckets by `created_at_ms DESC`.
  const sessionIter = db
    .prepare(
      `SELECT session_id, session_updated_at_ms
       FROM indexed_sessions
       ORDER BY session_updated_at_ms DESC, session_id DESC`,
    )
    .iterate() as unknown as Iterable<{ session_id: string; session_updated_at_ms: number }>;
  const singleSessionStmt = db.prepare(
    `SELECT session_id, message_id, role, created_at, content
     FROM search_messages
     WHERE session_id = ?
     ORDER BY created_at_ms DESC, message_seq DESC, message_id DESC`,
  );
  const singleSessionCountStmt = db.prepare(
    'SELECT COUNT(*) AS cnt FROM search_messages WHERE session_id = ?',
  );

  let visibleScanned = 0;
  const scanBucket = (bucketIds: string[]): boolean => {
    if (bucketIds.length === 1) {
      const sid = bucketIds[0]!;
      const rows = singleSessionStmt.iterate(sid) as unknown as Iterable<SearchMessageDbRow>;
      let scannedInSession = 0;
      for (const row of rows) {
        scannedInSession += 1;
        visibleScanned += 1;
        if (visibleScanned > SHORT_TERM_RECENT_WINDOW) return true;
        const lowerContent = row.content.toLowerCase();
        if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
        seenSessions.add(row.session_id);
        hits.push({
          sessionId: row.session_id,
          messageId: row.message_id,
          role: row.role,
          createdAt: row.created_at,
          content: row.content,
        });
        if (hits.length >= limit) return true;
        // Charge remaining messages in this session against the 4,000-row recency window
        // so SQLite matches PostgreSQL's exact `LIMIT 4000` pre-dedup boundary (R3).
        const countRow = singleSessionCountStmt.get(sid) as { cnt?: number } | undefined;
        const sessionTotal = Number(countRow?.cnt ?? scannedInSession);
        visibleScanned += Math.max(0, sessionTotal - scannedInSession);
        return visibleScanned >= SHORT_TERM_RECENT_WINDOW;
      }
      return false;
    }
    const filter = buildVisibleFilter(new Set(bucketIds), 'session_id');
    const rows = db
      .prepare(
        `SELECT session_id, message_id, role, created_at, content
         FROM search_messages
         WHERE ${filter.clause}
         ORDER BY created_at_ms DESC, message_seq DESC, message_id DESC
         LIMIT ?`,
      )
      .iterate(
        ...filter.params,
        Math.max(1, SHORT_TERM_RECENT_WINDOW - visibleScanned + 1),
      ) as unknown as Iterable<SearchMessageDbRow>;
    for (const row of rows) {
      visibleScanned += 1;
      if (visibleScanned > SHORT_TERM_RECENT_WINDOW) return true;
      if (seenSessions.has(row.session_id)) continue;
      const lowerContent = row.content.toLowerCase();
      if (!lowerTerms.every((term) => lowerContent.includes(term))) continue;
      seenSessions.add(row.session_id);
      hits.push({
        sessionId: row.session_id,
        messageId: row.message_id,
        role: row.role,
        createdAt: row.created_at,
        content: row.content,
      });
      if (hits.length >= limit) return true;
    }
    return false;
  };

  let bucketMs: number | undefined;
  let bucketIds: string[] = [];
  for (const s of sessionIter) {
    if (!visibleSessionIds.has(s.session_id)) continue;
    const ms = Number(s.session_updated_at_ms ?? 0);
    if (bucketMs !== undefined && ms !== bucketMs) {
      if (scanBucket(bucketIds)) return hits;
      bucketIds = [];
    }
    bucketMs = ms;
    bucketIds.push(s.session_id);
  }
  if (bucketIds.length > 0) {
    scanBucket(bucketIds);
  }
  return hits;
}
