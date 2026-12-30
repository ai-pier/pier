import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { refKey } from '@ai-pier/core/session-ownership';
import {
  PierError,
  type SessionOwnershipCommit,
  type SessionOwnershipState,
  type SessionOwnershipSnapshot,
  type SessionOwnershipStore,
  type StoredSessionClaim,
} from '@ai-pier/core';

const scopeSchema = z
  .object({
    family: z.string().min(1).max(64),
    storage: z.string().min(1).max(4096),
    scope: z.string().min(1).max(512).optional(),
  })
  .strict();
const refSchema = scopeSchema.extend({ nativeId: z.string().min(1).max(512) });
const ownerSchema = z
  .object({ source: z.string().min(1).max(128), nativeId: z.string().min(1).max(512) })
  .strict();
const claimSchema = z
  .object({
    key: z.string().regex(/^[a-f0-9]{64}$/),
    ref: refSchema,
    owner: ownerSchema,
    evidenceVersion: z.string().min(1).max(512),
  })
  .strict();
const stateSchema = z
  .object({
    reservations: z.array(
      z
        .object({
          scope: scopeSchema,
          cwd: z.string().min(1).max(4096),
          ownerNativeId: z.string().min(1).max(512),
          evidenceVersion: z.string().min(1).max(512),
          reason: z.literal('identity-pending'),
          source: z.string().min(1).max(128),
        })
        .strict(),
    ),
    coverage: z.array(
      z
        .object({
          source: z.string().min(1).max(128),
          scope: scopeSchema,
          state: z.enum(['complete', 'incomplete']),
          reasonCode: z.string().min(1).max(128).optional(),
        })
        .strict(),
    ),
    known: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
    conflicts: z.array(claimSchema).optional(),
  })
  .strict();
const emptyState = (): SessionOwnershipState => ({ reservations: [], coverage: [], known: [] });

/** Durable identity ledger in the EventStore database. It never stores conversation content. */
export class SqliteSessionOwnershipStore implements SessionOwnershipStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(directory: string) {
    this.db = new DatabaseSync(join(directory, 'events.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS session_ownership_claims (
        ref_key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_ownership_state (
        id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_ownership_generation (
        id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL);
      INSERT OR IGNORE INTO session_ownership_generation VALUES(1,0);`);
  }

  private claim(value: unknown): StoredSessionClaim {
    const claim = claimSchema.parse(value);
    if (claim.key !== refKey(claim.ref))
      throw new PierError(
        'ownership_store_corrupt',
        'Stored ownership identity is inconsistent.',
        503,
      );
    return claim;
  }

  private readClaims(): readonly StoredSessionClaim[] {
    return this.db
      .prepare('SELECT ref_key,payload FROM session_ownership_claims ORDER BY ref_key')
      .all()
      .map((row) => {
        const claim = this.claim(JSON.parse(String(row.payload)) as unknown);
        if (claim.key !== row.ref_key)
          throw new PierError(
            'ownership_store_corrupt',
            'Stored ownership key is inconsistent.',
            503,
          );
        return claim;
      });
  }

  async load(): Promise<readonly StoredSessionClaim[]> {
    return this.readClaims();
  }

  private readGeneration(): number {
    const value = this.db
      .prepare('SELECT generation FROM session_ownership_generation WHERE id=1')
      .get()?.generation;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      throw new PierError(
        'ownership_store_corrupt',
        'Stored ownership generation is invalid.',
        503,
      );
    return value;
  }

  async loadGeneration(): Promise<number> {
    return this.readGeneration();
  }

  async loadSnapshot(): Promise<SessionOwnershipSnapshot> {
    this.db.exec('BEGIN');
    try {
      const generation = this.readGeneration();
      const claims = this.readClaims();
      const state = this.readState();
      this.db.exec('COMMIT');
      return { claims, state, generation };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private readState(): SessionOwnershipState {
    const row = this.db.prepare('SELECT payload FROM session_ownership_state WHERE id=1').get();
    const state = row
      ? stateSchema.parse(JSON.parse(String(row.payload)) as unknown)
      : emptyState();
    for (const conflict of state.conflicts ?? []) this.claim(conflict);
    return state;
  }

  async loadState(): Promise<SessionOwnershipState> {
    return this.readState();
  }

  async commit(input: SessionOwnershipCommit): Promise<void> {
    // Validate before taking the writer lock. A malformed batch cannot partly update the ledger.
    const upserts = input.upserts.map((claim) => this.claim(claim));
    const releases = input.releases.map(({ key, owner }) => ({
      key: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(key),
      owner: ownerSchema.parse(owner),
    }));
    const expectedGeneration =
      input.expectedGeneration === undefined
        ? undefined
        : z
            .number()
            .int()
            .nonnegative()
            .max(Number.MAX_SAFE_INTEGER)
            .parse(input.expectedGeneration);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const generation = this.readGeneration();
      if (expectedGeneration !== undefined && expectedGeneration !== generation)
        throw new PierError(
          'ownership_changed',
          'Session ownership changed during inventory. Refresh explicitly before publishing.',
          409,
        );
      if (generation === Number.MAX_SAFE_INTEGER)
        throw new PierError('ownership_store_corrupt', 'Ownership generation limit exceeded.', 503);
      const state = this.readState();
      const next = stateSchema.parse({
        reservations: input.reservations ?? state.reservations,
        coverage: input.coverage ?? state.coverage,
        known: input.known ?? state.known,
        conflicts: (input.conflicts ?? state.conflicts)?.filter(
          (claim) =>
            !releases.some(
              (release) =>
                release.key === claim.key &&
                release.owner.source === claim.owner.source &&
                release.owner.nativeId === claim.owner.nativeId,
            ),
        ),
      });
      for (const conflict of next.conflicts ?? []) this.claim(conflict);
      const get = this.db.prepare('SELECT payload FROM session_ownership_claims WHERE ref_key=?');
      const remove = this.db.prepare('DELETE FROM session_ownership_claims WHERE ref_key=?');
      for (const release of releases) {
        const row = get.get(release.key);
        if (!row) continue;
        const current = this.claim(JSON.parse(String(row.payload)) as unknown);
        if (
          current.owner.source !== release.owner.source ||
          current.owner.nativeId !== release.owner.nativeId
        ) {
          if (
            (state.conflicts ?? []).some(
              (claim) =>
                claim.key === release.key &&
                claim.owner.source === release.owner.source &&
                claim.owner.nativeId === release.owner.nativeId,
            )
          )
            continue;
          throw new PierError(
            'ownership_conflict',
            'Only a recorded owner can release its claim.',
            409,
          );
        }
        remove.run(release.key);
      }
      const save = this.db.prepare(`INSERT INTO session_ownership_claims VALUES(?,?)
        ON CONFLICT(ref_key) DO UPDATE SET payload=excluded.payload`);
      for (const claim of upserts) {
        const row = get.get(claim.key);
        if (row) {
          const current = this.claim(JSON.parse(String(row.payload)) as unknown);
          if (
            current.owner.source !== claim.owner.source ||
            current.owner.nativeId !== claim.owner.nativeId
          )
            throw new PierError(
              'ownership_conflict',
              'A competing session owner is already recorded.',
              409,
            );
        }
        save.run(claim.key, JSON.stringify(claim));
      }
      this.db
        .prepare(
          `INSERT INTO session_ownership_state VALUES(1,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
        )
        .run(JSON.stringify(next));
      this.db
        .prepare('UPDATE session_ownership_generation SET generation=? WHERE id=1')
        .run(generation + 1);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
