import { randomUUID, createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalQuotaScope, QuotaOwner, QuotaView } from '@ai-pier/core';
import { sameTarget, mergeSnapshot, snapshotFresh } from './quota-observations.ts';
import { quotaScopeSchema, quotaViewSchema } from './quota-schema.ts';

export function quotaOwnerKey(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? 'runtime:' + owner.agent : 'provider:' + owner.providerId;
}
export function quotaRecordKey(sourceBindingId: string, owner: QuotaOwner): string {
  return JSON.stringify([sourceBindingId, quotaOwnerKey(owner)]);
}
/**
 * The canonical placeholder source for a channel that has never proven its
 * account. The key shape is durable: existing rows and persisted views predate
 * the `runtime:`/`provider:` owner prefix, so it must stay `source:ownerId:unverified`.
 */
export function unverifiedScopeSource(sourceBindingId: string, owner: QuotaOwner): string {
  const ownerId = owner.kind === 'runtime' ? owner.agent : owner.providerId;
  return sourceBindingId + ':' + ownerId + ':unverified';
}
/** Device-private quota facts. No vendor credentials or personal account identity are stored. */
export class QuotaStore {
  private readonly db: DatabaseSync;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'provider-quota.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS quota_scopes (source TEXT PRIMARY KEY, scope TEXT NOT NULL, identity_digest TEXT);
      CREATE INDEX IF NOT EXISTS quota_scopes_identity ON quota_scopes(identity_digest);
      CREATE TABLE IF NOT EXISTS quota_views (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_attempts (key TEXT PRIMARY KEY, attempted_at TEXT NOT NULL, allowed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_provenance (session_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_active_outcomes (scope_key TEXT PRIMARY KEY, failed INTEGER NOT NULL CHECK(failed IN (0,1)));`);
  }
  private scopeIdUsedByOtherSource(quotaScopeId: string, excludeSource: string): boolean {
    const rows = this.db
      .prepare('SELECT scope FROM quota_scopes WHERE source != ?')
      .all(excludeSource);
    for (const row of rows) {
      const parsed = quotaScopeSchema.parse(JSON.parse(String(row.scope)));
      if (parsed.quotaScopeId === quotaScopeId) return true;
    }
    return false;
  }
  /**
   * When a legacy row (`identity_digest IS NULL`) converges onto an already-upgraded
   * sibling's shared scope, re-project its persisted views in the same transaction so
   * neither startup order drops the sole or fresher historical snapshot.
   */
  private migrateLegacyViewsToScope(from: LocalQuotaScope, to: LocalQuotaScope): void {
    if (from.quotaScopeId === to.quotaScopeId && from.accountGeneration === to.accountGeneration) {
      return;
    }
    const rows = this.db.prepare('SELECT key, value FROM quota_views').all();
    for (const row of rows) {
      const view = quotaViewSchema.parse(JSON.parse(String(row.value)));
      if (
        view.target.quotaScopeId !== from.quotaScopeId ||
        view.target.accountGeneration !== from.accountGeneration
      ) {
        continue;
      }
      const nextTarget = {
        ...view.target,
        quotaScopeId: to.quotaScopeId,
        accountGeneration: to.accountGeneration,
      };
      const migrated: QuotaView = {
        ...view,
        target: nextTarget,
        current:
          view.current.kind === 'available'
            ? {
                kind: 'available',
                snapshot: { ...view.current.snapshot, target: nextTarget },
              }
            : view.current,
        ...(view.lastSnapshot && {
          lastSnapshot: { ...view.lastSnapshot, target: nextTarget },
        }),
      };
      quotaViewSchema.parse(migrated);
      this.db
        .prepare('UPDATE quota_views SET value=? WHERE key=?')
        .run(JSON.stringify(migrated), String(row.key));
    }
  }
  scope(source: string, accountIdentity?: string): LocalQuotaScope {
    const digest =
      accountIdentity === undefined
        ? undefined
        : createHash('sha256').update(accountIdentity).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT scope,identity_digest FROM quota_scopes WHERE source=?')
        .get(source);
      const previous = row ? quotaScopeSchema.parse(JSON.parse(String(row.scope))) : undefined;
      const previousDigest =
        row && row.identity_digest !== null && row.identity_digest !== undefined
          ? String(row.identity_digest)
          : undefined;
      let scope: LocalQuotaScope;
      let nextDigest: string | null = digest ?? null;
      if (digest === undefined) {
        if (previousDigest !== undefined) {
          // Previously verified account lost identity (logout / unreadable / mismatch):
          // immediately detach from any shared pool, clear identity_digest, and rotate generation.
          const reuseScopeId =
            previous && !this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
              ? previous.quotaScopeId
              : randomUUID();
          scope = { quotaScopeId: reuseScopeId, accountGeneration: randomUUID() };
          nextDigest = null;
        } else {
          // Never bound to an accountIdentity (e.g. runtimes that do not supply identity).
          scope = previous ?? { quotaScopeId: randomUUID(), accountGeneration: randomUUID() };
          nextDigest = null;
        }
      } else if (previous && previousDigest === digest) {
        scope = previous;
      } else {
        const peer = this.db
          .prepare(
            'SELECT scope FROM quota_scopes WHERE identity_digest=? AND source!=? ORDER BY rowid ASC LIMIT 1',
          )
          .get(digest, source);
        if (peer) {
          // Verified identical account identity across sources on this device converges to one shared pool.
          scope = quotaScopeSchema.parse(JSON.parse(String(peer.scope)));
          if (previous && previousDigest === undefined) {
            this.migrateLegacyViewsToScope(previous, scope);
          }
        } else if (
          previous &&
          previousDigest === undefined &&
          !this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
        ) {
          // Legacy row upgrade (NULL -> digest): preserve durable scope & generation so existing snapshots survive.
          scope = previous;
        } else {
          // Account changed or brand new source; mint a fresh scopeId if the previous one is still shared by another source.
          const reuseScopeId =
            previous && !this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
              ? previous.quotaScopeId
              : randomUUID();
          scope = { quotaScopeId: reuseScopeId, accountGeneration: randomUUID() };
        }
      }
      this.db
        .prepare(
          'INSERT INTO quota_scopes(source,scope,identity_digest) VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET scope=excluded.scope,identity_digest=excluded.identity_digest',
        )
        .run(source, JSON.stringify(scope), nextDigest);
      this.db.exec('COMMIT');
      return scope;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Read-only lookup; never creates a placeholder while classifying a target. */
  peekScope(source: string): LocalQuotaScope | undefined {
    const row = this.db.prepare('SELECT scope FROM quota_scopes WHERE source=?').get(source);
    return row ? quotaScopeSchema.parse(JSON.parse(String(row.scope))) : undefined;
  }
  read(key: string): QuotaView | undefined {
    const row = this.db.prepare('SELECT value FROM quota_views WHERE key=?').get(key);
    return row ? quotaViewSchema.parse(JSON.parse(String(row.value))) : undefined;
  }
  write(key: string, view: QuotaView): void {
    quotaViewSchema.parse(view);
    this.db
      .prepare(
        'INSERT INTO quota_views(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, JSON.stringify(view));
  }
  activeFailure(flightKey: string): boolean {
    return (
      this.db.prepare('SELECT failed FROM quota_active_outcomes WHERE scope_key=?').get(flightKey)
        ?.failed === 1
    );
  }
  /** Active outcome and its view are one durable fact; passive writes never alter that outcome. */
  writeActive(key: string, view: QuotaView, flightKey: string): void {
    quotaViewSchema.parse(view);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.write(key, view);
      this.db
        .prepare(
          'INSERT INTO quota_active_outcomes(scope_key,failed) VALUES(?,?) ON CONFLICT(scope_key) DO UPDATE SET failed=excluded.failed',
        )
        .run(flightKey, view.current.kind === 'failed' ? 1 : 0);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Serialize passive commits with active outcomes, including other live device processes. */
  writePassive(
    key: string,
    view: QuotaView,
    flightKey: string,
    now = Date.now(),
    ttl = 60_000,
  ): QuotaView {
    quotaViewSchema.parse(view);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latest = this.read(key);
      let committed = view;
      if (latest && sameTarget(latest.target, view.target)) {
        const priorSnapshot =
          latest.current.kind === 'available' ? latest.current.snapshot : latest.lastSnapshot;
        const incomingSnapshot =
          view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
        const snapshot = incomingSnapshot
          ? mergeSnapshot(priorSnapshot, incomingSnapshot)
          : priorSnapshot;
        const current =
          this.activeFailure(flightKey) && latest.current.kind === 'failed'
            ? latest.current
            : view.current.kind === 'available' && snapshot
              ? { kind: 'available' as const, snapshot }
              : view.current;
        const latestSyncNewer = Boolean(
          latest.fetchedAt &&
          (!view.fetchedAt || Date.parse(latest.fetchedAt) > Date.parse(view.fetchedAt)),
        );
        committed = {
          ...view,
          current,
          ...(snapshot && { lastSnapshot: snapshot }),
          capabilities: latestSyncNewer
            ? (latest.capabilities ?? view.capabilities)
            : (view.capabilities ?? latest.capabilities),
          freshness:
            current.kind === 'available' && snapshotFresh(current.snapshot, now, ttl)
              ? 'fresh'
              : 'stale',
          nextRefreshAt: this.nextAllowed(flightKey) ?? latest.nextRefreshAt ?? view.nextRefreshAt,
          fetchedAt:
            latest.fetchedAt &&
            (!view.fetchedAt || Date.parse(latest.fetchedAt) > Date.parse(view.fetchedAt))
              ? latest.fetchedAt
              : view.fetchedAt,
        };
      }
      this.write(key, committed);
      this.db.exec('COMMIT');
      return committed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  nextAllowed(key: string): string | undefined {
    const row = this.db.prepare('SELECT allowed_at FROM quota_attempts WHERE key=?').get(key);
    return row ? String(row.allowed_at) : undefined;
  }
  /** An atomic persisted cooldown lease also excludes refreshes from another live process. */
  reserve(key: string, now: number, cooldownMs: number): boolean {
    return this.reserveAll([key], now, cooldownMs);
  }
  /**
   * Atomically reserve a set of cooldown keys (e.g. source key + shared runtime pool key
   * + sibling keys) inside one SQLite `BEGIN IMMEDIATE` transaction so concurrent processes
   * cannot both pass cooldown checks for the same shared account pool.
   */
  reserveAll(keys: readonly string[], now: number, cooldownMs: number): boolean {
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const key of uniqueKeys) {
        const next = this.nextAllowed(key);
        if (next && Date.parse(next) > now) {
          this.db.exec('ROLLBACK');
          return false;
        }
      }
      const attemptedAt = new Date(now).toISOString();
      const allowedAt = new Date(now + cooldownMs).toISOString();
      const stmt = this.db.prepare(
        'INSERT INTO quota_attempts(key,attempted_at,allowed_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at,allowed_at=excluded.allowed_at',
      );
      for (const key of uniqueKeys) {
        stmt.run(key, attemptedAt, allowedAt);
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  defer(key: string, retryAt: string): void {
    this.deferAll([key], retryAt);
  }
  deferAll(keys: readonly string[], retryAt: string): void {
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const update = this.db.prepare('UPDATE quota_attempts SET allowed_at=? WHERE key=?');
      for (const key of uniqueKeys) {
        const next = this.nextAllowed(key);
        if (!next || Date.parse(retryAt) > Date.parse(next)) {
          update.run(retryAt, key);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Align a shared-pool sibling's cooldown lease with the pool refresh outcome. */
  syncCooldown(key: string, attemptedAt: string, allowedAt: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.nextAllowed(key);
      const effectiveAllowed =
        existing && Date.parse(existing) > Date.parse(allowedAt) ? existing : allowedAt;
      this.db
        .prepare(
          'INSERT INTO quota_attempts(key,attempted_at,allowed_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at,allowed_at=excluded.allowed_at',
        )
        .run(key, attemptedAt, effectiveAllowed);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  rememberProvenance(sessionId: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO quota_provenance(session_id,value) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET value=excluded.value',
      )
      .run(sessionId, JSON.stringify(value));
  }
  close(): void {
    this.db.close();
  }
}
