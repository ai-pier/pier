import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainDigestAction, CaptainDigestActor, CaptainDigestEntry } from '../model.ts';
import type {
  CreateDigestEntryInput,
  DigestArchiveStats,
  ListDigestEntriesFilter,
} from './contract.ts';
import type { CaptainPgTables } from './migrations.ts';
import { mapDigestArchiveRow, type RawDigestArchiveRow } from './triage-mappers.ts';

function resolveInputActor(input: CreateDigestEntryInput): CaptainDigestActor {
  return input.actor ?? 'auto';
}

function resolveInputAction(input: CreateDigestEntryInput): CaptainDigestAction {
  if (input.action) return input.action;
  return input.kind === 'completed' ? 'completed' : 'progress';
}

function appendSqliteActorClause(
  actors: readonly CaptainDigestActor[] | undefined,
  clauses: string[],
  params: Array<string | number>,
): void {
  if (!actors || actors.length === 0) return;
  const unique = [...new Set(actors)];
  const placeholders = unique.map(() => '?').join(', ');
  params.push(...unique);
  // Legacy rows written before Migration v8 have actor IS NULL, which maps to 'auto'.
  if (unique.includes('auto')) {
    clauses.push(`(actor IN (${placeholders}) OR actor IS NULL)`);
  } else {
    clauses.push(`actor IN (${placeholders})`);
  }
}

function appendPostgresActorClause(
  actors: readonly CaptainDigestActor[] | undefined,
  clauses: string[],
  params: unknown[],
): void {
  if (!actors || actors.length === 0) return;
  const unique = [...new Set(actors)];
  const placeholders: string[] = [];
  for (const actor of unique) {
    params.push(actor);
    placeholders.push(`$${params.length}`);
  }
  const inExpr = `actor IN (${placeholders.join(', ')})`;
  if (unique.includes('auto')) {
    clauses.push(`(${inExpr} OR actor IS NULL)`);
  } else {
    clauses.push(inExpr);
  }
}

export class SqliteCaptainDigestArchiveRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  createDigestEntry(input: CreateDigestEntryInput): {
    entry: CaptainDigestEntry;
    created: boolean;
  } {
    if (input.sessionId && input.sourceTurnId) {
      const existing = this.db
        .prepare(
          `SELECT * FROM captain_digest_archive
           WHERE captain_id = ? AND session_id = ? AND source_turn_id = ?`,
        )
        .get(input.captainId, input.sessionId, input.sourceTurnId) as
        | RawDigestArchiveRow
        | undefined;
      if (existing) {
        return { entry: mapDigestArchiveRow(existing), created: false };
      }
    }

    const now = input.createdAt ?? new Date().toISOString();
    const actor = resolveInputActor(input);
    const action = resolveInputAction(input);
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_digest_archive (
           id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
           title, summary, kind, actor, action, basis, outcome, needs_look, seen, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        input.id,
        input.captainId,
        input.ownerId,
        input.matterId ?? null,
        input.matterTitle ?? null,
        input.sessionId ?? null,
        input.sourceTurnId ?? null,
        input.title,
        input.summary,
        input.kind,
        actor,
        action,
        input.basis ?? null,
        input.outcome ?? null,
        input.needsLook ? 1 : 0,
        now,
      );
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      const inserted = this.db
        .prepare('SELECT * FROM captain_digest_archive WHERE id = ?')
        .get(input.id) as unknown as RawDigestArchiveRow;
      return { entry: mapDigestArchiveRow(inserted), created: true };
    }
    const raced = this.db
      .prepare(
        `SELECT * FROM captain_digest_archive
         WHERE captain_id = ? AND session_id = ? AND source_turn_id = ?`,
      )
      .get(
        input.captainId,
        input.sessionId ?? null,
        input.sourceTurnId ?? null,
      ) as unknown as RawDigestArchiveRow;
    return { entry: mapDigestArchiveRow(raced), created: false };
  }

  listDigestEntries(filter: ListDigestEntriesFilter): CaptainDigestEntry[] {
    const clauses: string[] = ['owner_id = ?'];
    const params: Array<string | number> = [filter.ownerId];
    if (filter.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter.since) {
      clauses.push('created_at >= ?');
      params.push(filter.since);
    }
    appendSqliteActorClause(filter.actors, clauses, params);
    if (filter.before) {
      clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(filter.before.createdAt, filter.before.createdAt, filter.before.id);
    }
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 50));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_digest_archive
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as RawDigestArchiveRow[];
    return rows.map(mapDigestArchiveRow);
  }

  countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): DigestArchiveStats {
    const clauses: string[] = ['owner_id = ?'];
    const params: Array<string | number> = [filter.ownerId];
    if (filter.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    if (filter.since) {
      clauses.push('created_at >= ?');
      params.push(filter.since);
    }
    appendSqliteActorClause(filter.actors, clauses, params);
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN seen = 0 THEN 1 ELSE 0 END), 0) AS unseen_count,
           COALESCE(MAX(CASE WHEN seen = 0 AND needs_look = 1 THEN 1 ELSE 0 END), 0) AS has_needs_look
         FROM captain_digest_archive
         WHERE ${clauses.join(' AND ')}`,
      )
      .get(...params) as
      | { total: number; unseen_count: number; has_needs_look: number }
      | undefined;
    return {
      total: Number(row?.total ?? 0),
      unseenCount: Number(row?.unseen_count ?? 0),
      needsLook: Number(row?.has_needs_look ?? 0) > 0,
    };
  }

  markDigestEntriesSeen(ownerId: string, captainId?: string): number {
    const res = captainId
      ? this.db
          .prepare(
            'UPDATE captain_digest_archive SET seen = 1 WHERE owner_id = ? AND captain_id = ? AND seen = 0',
          )
          .run(ownerId, captainId)
      : this.db
          .prepare('UPDATE captain_digest_archive SET seen = 1 WHERE owner_id = ? AND seen = 0')
          .run(ownerId);
    const changed = Number(res.changes);
    if (changed > 0) this.bumpRevision();
    return changed;
  }
}

export class PostgresCaptainDigestArchiveRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly bumpRevision: () => Promise<number>;

  constructor(
    db: PluginPostgresDatabaseContext,
    tables: CaptainPgTables,
    bumpRevision: () => Promise<number>,
  ) {
    this.db = db;
    this.tables = tables;
    this.bumpRevision = bumpRevision;
  }

  async createDigestEntry(input: CreateDigestEntryInput): Promise<{
    entry: CaptainDigestEntry;
    created: boolean;
  }> {
    if (input.sessionId && input.sourceTurnId) {
      const existing = await this.db.query<RawDigestArchiveRow>(
        `SELECT * FROM ${this.tables.digestArchive}
         WHERE captain_id = $1 AND session_id = $2 AND source_turn_id = $3`,
        [input.captainId, input.sessionId, input.sourceTurnId],
      );
      if (existing.rows[0]) {
        return { entry: mapDigestArchiveRow(existing.rows[0]), created: false };
      }
    }

    const now = input.createdAt ?? new Date().toISOString();
    const actor = resolveInputActor(input);
    const action = resolveInputAction(input);
    const res = await this.db.query<RawDigestArchiveRow>(
      `INSERT INTO ${this.tables.digestArchive} (
         id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
         title, summary, kind, actor, action, basis, outcome, needs_look, seen, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE, $16)
       ON CONFLICT (captain_id, session_id, source_turn_id)
         WHERE session_id IS NOT NULL AND source_turn_id IS NOT NULL
         DO NOTHING
       RETURNING *`,
      [
        input.id,
        input.captainId,
        input.ownerId,
        input.matterId ?? null,
        input.matterTitle ?? null,
        input.sessionId ?? null,
        input.sourceTurnId ?? null,
        input.title,
        input.summary,
        input.kind,
        actor,
        action,
        input.basis ?? null,
        input.outcome ?? null,
        Boolean(input.needsLook),
        now,
      ],
    );
    if (res.rows[0]) {
      await this.bumpRevision();
      return { entry: mapDigestArchiveRow(res.rows[0]), created: true };
    }
    const raced = await this.db.query<RawDigestArchiveRow>(
      `SELECT * FROM ${this.tables.digestArchive}
       WHERE captain_id = $1 AND session_id = $2 AND source_turn_id = $3`,
      [input.captainId, input.sessionId ?? null, input.sourceTurnId ?? null],
    );
    return { entry: mapDigestArchiveRow(raced.rows[0]!), created: false };
  }

  async listDigestEntries(filter: ListDigestEntriesFilter): Promise<CaptainDigestEntry[]> {
    const clauses: string[] = ['owner_id = $1'];
    const params: unknown[] = [filter.ownerId];
    if (filter.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter.since) {
      params.push(filter.since);
      clauses.push(`created_at >= $${params.length}`);
    }
    appendPostgresActorClause(filter.actors, clauses, params);
    if (filter.before) {
      params.push(filter.before.createdAt);
      const createdParam = params.length;
      params.push(filter.before.id);
      const idParam = params.length;
      clauses.push(
        `(created_at < $${createdParam} OR (created_at = $${createdParam} AND id < $${idParam}))`,
      );
    }
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 50));
    params.push(limit);
    const res = await this.db.query<RawDigestArchiveRow>(
      `SELECT * FROM ${this.tables.digestArchive}
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapDigestArchiveRow);
  }

  async countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): Promise<DigestArchiveStats> {
    const clauses: string[] = ['owner_id = $1'];
    const params: unknown[] = [filter.ownerId];
    if (filter.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    if (filter.since) {
      params.push(filter.since);
      clauses.push(`created_at >= $${params.length}`);
    }
    appendPostgresActorClause(filter.actors, clauses, params);
    const res = await this.db.query<{
      total: number | string;
      unseen_count: number | string;
      has_needs_look: boolean;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COALESCE(SUM(CASE WHEN seen = FALSE THEN 1 ELSE 0 END), 0)::int AS unseen_count,
         COALESCE(BOOL_OR(seen = FALSE AND needs_look = TRUE), FALSE) AS has_needs_look
       FROM ${this.tables.digestArchive}
       WHERE ${clauses.join(' AND ')}`,
      params,
    );
    const row = res.rows[0];
    return {
      total: Number(row?.total ?? 0),
      unseenCount: Number(row?.unseen_count ?? 0),
      needsLook: Boolean(row?.has_needs_look),
    };
  }

  async markDigestEntriesSeen(ownerId: string, captainId?: string): Promise<number> {
    const res = captainId
      ? await this.db.query(
          `UPDATE ${this.tables.digestArchive} SET seen = TRUE WHERE owner_id = $1 AND captain_id = $2 AND seen = FALSE`,
          [ownerId, captainId],
        )
      : await this.db.query(
          `UPDATE ${this.tables.digestArchive} SET seen = TRUE WHERE owner_id = $1 AND seen = FALSE`,
          [ownerId],
        );
    const changed = res.rowCount ?? 0;
    if (changed > 0) await this.bumpRevision();
    return changed;
  }
}
