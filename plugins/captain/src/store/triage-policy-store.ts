import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import type { CaptainDigestEntry, CaptainTriagePolicy } from '../model.ts';
import type {
  CreateDigestEntryInput,
  CreateTriagePolicyInput,
  DigestArchiveStats,
  ListDigestEntriesFilter,
} from './contract.ts';
import {
  PostgresCaptainDigestArchiveRepo,
  SqliteCaptainDigestArchiveRepo,
} from './digest-archive-store.ts';
import type { CaptainPgTables } from './migrations.ts';
import { mapTriagePolicyRow, type RawTriagePolicyRow } from './triage-mappers.ts';

export class SqliteCaptainTriagePolicyRepo {
  private readonly db: DatabaseSync;
  private readonly bumpRevision: () => number;
  private readonly digest: SqliteCaptainDigestArchiveRepo;

  constructor(db: DatabaseSync, bumpRevision: () => number) {
    this.db = db;
    this.bumpRevision = bumpRevision;
    this.digest = new SqliteCaptainDigestArchiveRepo(db, bumpRevision);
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
    return this.digest.createDigestEntry(input);
  }

  listDigestEntries(filter: ListDigestEntriesFilter): CaptainDigestEntry[] {
    return this.digest.listDigestEntries(filter);
  }

  countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): DigestArchiveStats {
    return this.digest.countDigestEntries(filter);
  }

  markDigestEntriesSeen(ownerId: string, captainId?: string): number {
    return this.digest.markDigestEntriesSeen(ownerId, captainId);
  }
}

export class PostgresCaptainTriagePolicyRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly bumpRevision: () => Promise<number>;
  private readonly digest: PostgresCaptainDigestArchiveRepo;

  constructor(
    db: PluginPostgresDatabaseContext,
    tables: CaptainPgTables,
    bumpRevision: () => Promise<number>,
  ) {
    this.db = db;
    this.tables = tables;
    this.bumpRevision = bumpRevision;
    this.digest = new PostgresCaptainDigestArchiveRepo(db, tables, bumpRevision);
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

  createDigestEntry(input: CreateDigestEntryInput): Promise<{
    entry: CaptainDigestEntry;
    created: boolean;
  }> {
    return this.digest.createDigestEntry(input);
  }

  listDigestEntries(filter: ListDigestEntriesFilter): Promise<CaptainDigestEntry[]> {
    return this.digest.listDigestEntries(filter);
  }

  countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): Promise<DigestArchiveStats> {
    return this.digest.countDigestEntries(filter);
  }

  markDigestEntriesSeen(ownerId: string, captainId?: string): Promise<number> {
    return this.digest.markDigestEntriesSeen(ownerId, captainId);
  }
}
