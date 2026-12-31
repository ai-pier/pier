import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainDigestEntry, CaptainTriagePolicy } from '../model.ts';
import type { CreateDigestEntryInput, CreateTriagePolicyInput } from './contract.ts';
import type { CaptainPgTables } from './migrations.ts';
import {
  mapDigestArchiveRow,
  mapTriagePolicyRow,
  type RawDigestArchiveRow,
  type RawTriagePolicyRow,
} from './triage-mappers.ts';

export class SqliteCaptainTriagePolicyRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
  }

  createTriagePolicy(input: CreateTriagePolicyInput): {
    policy: CaptainTriagePolicy;
    created: boolean;
  } {
    const existing = this.db
      .prepare(
        `SELECT * FROM captain_triage_policies
         WHERE owner_subject = ?
           AND COALESCE(captain_id, '') = COALESCE(?, '')
           AND COALESCE(matter_id, '') = COALESCE(?, '')
           AND pattern_kind = ?
           AND pattern_value = ?
           AND action = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(
        input.ownerSubject,
        input.captainId ?? null,
        input.matterId ?? null,
        input.patternKind,
        input.patternValue,
        input.action,
      ) as RawTriagePolicyRow | undefined;
    if (existing) {
      return { policy: mapTriagePolicyRow(existing), created: false };
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_triage_policies (
           id, owner_subject, captain_id, matter_id, pattern_kind, pattern_value, action, note, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.ownerSubject,
        input.captainId ?? null,
        input.matterId ?? null,
        input.patternKind,
        input.patternValue,
        input.action,
        input.note ?? null,
        now,
      );
    this.bumpRevision();
    return { policy: this.getTriagePolicy(input.id)!, created: true };
  }

  getTriagePolicy(id: string): CaptainTriagePolicy | undefined {
    const row = this.db.prepare('SELECT * FROM captain_triage_policies WHERE id = ?').get(id) as
      | RawTriagePolicyRow
      | undefined;
    return row ? mapTriagePolicyRow(row) : undefined;
  }

  listTriagePolicies(filter: {
    ownerSubject: string;
    captainId?: string;
    matterId?: string;
    includeGlobal?: boolean;
  }): CaptainTriagePolicy[] {
    const clauses: string[] = ['owner_subject = ?'];
    const params: string[] = [filter.ownerSubject];
    const includeGlobal = filter.includeGlobal !== false;
    if (filter.captainId) {
      if (includeGlobal) {
        clauses.push('(captain_id = ? OR captain_id IS NULL)');
      } else {
        clauses.push('captain_id = ?');
      }
      params.push(filter.captainId);
    }
    if (filter.matterId) {
      if (includeGlobal) {
        clauses.push('(matter_id = ? OR matter_id IS NULL)');
      } else {
        clauses.push('matter_id = ?');
      }
      params.push(filter.matterId);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM captain_triage_policies
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...params) as unknown as RawTriagePolicyRow[];
    return rows.map(mapTriagePolicyRow);
  }

  deleteTriagePolicy(ownerSubject: string, id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM captain_triage_policies WHERE id = ? AND owner_subject = ?')
      .run(id, ownerSubject);
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return true;
    }
    return false;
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

    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO captain_digest_archive (
           id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
           title, summary, kind, needs_look, seen, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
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

  listDigestEntries(filter: {
    ownerId: string;
    captainId?: string;
    limit?: number;
  }): CaptainDigestEntry[] {
    const clauses: string[] = ['owner_id = ?'];
    const params: Array<string | number> = [filter.ownerId];
    if (filter.captainId) {
      clauses.push('captain_id = ?');
      params.push(filter.captainId);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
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

export class PostgresCaptainTriagePolicyRepo {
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

  async createTriagePolicy(input: CreateTriagePolicyInput): Promise<{
    policy: CaptainTriagePolicy;
    created: boolean;
  }> {
    const existing = await this.db.query<RawTriagePolicyRow>(
      `SELECT * FROM ${this.tables.triagePolicies}
       WHERE owner_subject = $1
         AND COALESCE(captain_id, '') = COALESCE($2, '')
         AND COALESCE(matter_id, '') = COALESCE($3, '')
         AND pattern_kind = $4
         AND pattern_value = $5
         AND action = $6
       ORDER BY created_at DESC LIMIT 1`,
      [
        input.ownerSubject,
        input.captainId ?? null,
        input.matterId ?? null,
        input.patternKind,
        input.patternValue,
        input.action,
      ],
    );
    if (existing.rows[0]) {
      return { policy: mapTriagePolicyRow(existing.rows[0]), created: false };
    }

    const now = new Date().toISOString();
    const res = await this.db.query<RawTriagePolicyRow>(
      `INSERT INTO ${this.tables.triagePolicies} (
         id, owner_subject, captain_id, matter_id, pattern_kind, pattern_value, action, note, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        input.id,
        input.ownerSubject,
        input.captainId ?? null,
        input.matterId ?? null,
        input.patternKind,
        input.patternValue,
        input.action,
        input.note ?? null,
        now,
      ],
    );
    await this.bumpRevision();
    return { policy: mapTriagePolicyRow(res.rows[0]!), created: true };
  }

  async getTriagePolicy(id: string): Promise<CaptainTriagePolicy | undefined> {
    const res = await this.db.query<RawTriagePolicyRow>(
      `SELECT * FROM ${this.tables.triagePolicies} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapTriagePolicyRow(res.rows[0]) : undefined;
  }

  async listTriagePolicies(filter: {
    ownerSubject: string;
    captainId?: string;
    matterId?: string;
    includeGlobal?: boolean;
  }): Promise<CaptainTriagePolicy[]> {
    const clauses: string[] = ['owner_subject = $1'];
    const params: unknown[] = [filter.ownerSubject];
    const includeGlobal = filter.includeGlobal !== false;
    if (filter.captainId) {
      params.push(filter.captainId);
      clauses.push(
        includeGlobal
          ? `(captain_id = $${params.length} OR captain_id IS NULL)`
          : `captain_id = $${params.length}`,
      );
    }
    if (filter.matterId) {
      params.push(filter.matterId);
      clauses.push(
        includeGlobal
          ? `(matter_id = $${params.length} OR matter_id IS NULL)`
          : `matter_id = $${params.length}`,
      );
    }
    const res = await this.db.query<RawTriagePolicyRow>(
      `SELECT * FROM ${this.tables.triagePolicies}
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, id DESC`,
      params,
    );
    return res.rows.map(mapTriagePolicyRow);
  }

  async deleteTriagePolicy(ownerSubject: string, id: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.tables.triagePolicies} WHERE id = $1 AND owner_subject = $2`,
      [id, ownerSubject],
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.bumpRevision();
      return true;
    }
    return false;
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

    const now = new Date().toISOString();
    const res = await this.db.query<RawDigestArchiveRow>(
      `INSERT INTO ${this.tables.digestArchive} (
         id, captain_id, owner_id, matter_id, matter_title, session_id, source_turn_id,
         title, summary, kind, needs_look, seen, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, $12)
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

  async listDigestEntries(filter: {
    ownerId: string;
    captainId?: string;
    limit?: number;
  }): Promise<CaptainDigestEntry[]> {
    const clauses: string[] = ['owner_id = $1'];
    const params: unknown[] = [filter.ownerId];
    if (filter.captainId) {
      params.push(filter.captainId);
      clauses.push(`captain_id = $${params.length}`);
    }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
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
