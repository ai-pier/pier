import { randomUUID, createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LocalQuotaScope, QuotaOwner, QuotaView } from '@ai-pier/core';
import { quotaFlightKey, sameTarget, mergeSnapshot, snapshotFresh } from './quota-observations.ts';
import { quotaScopeSchema, quotaViewSchema } from './quota-schema.ts';

export type QuotaIdentityState = 'legacy' | 'verified' | 'detached';

function accountDigest(accountIdentity?: string): string | undefined {
  return accountIdentity === undefined
    ? undefined
    : createHash('sha256').update(accountIdentity).digest('hex');
}

function derivedRuntimeBindingId(source: string): string | undefined {
  const sep = source.indexOf(':');
  if (sep <= 0) return undefined;
  const agent = source.slice(0, sep);
  const profilePath = source.slice(sep + 1);
  if (!profilePath) return undefined;
  return agent + '.' + createHash('sha256').update(profilePath).digest('hex').slice(0, 24);
}

function runtimePoolKeyFor(deviceId: string, scope: LocalQuotaScope): string {
  return JSON.stringify([deviceId, 'runtime-pool', scope.quotaScopeId, scope.accountGeneration]);
}

function snapshotObservedMs(view: QuotaView): number {
  const iso =
    view.current.kind === 'available'
      ? view.current.snapshot.observedAt
      : view.lastSnapshot?.observedAt;
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : -1;
}

function remapFlightKeyScope(
  rawKey: string,
  from: LocalQuotaScope,
  to: LocalQuotaScope,
): { deviceId: string; ownerKind: string; newKey: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawKey);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 6 ||
    !parsed.every((part) => typeof part === 'string')
  ) {
    return undefined;
  }
  const [deviceId, sourceBindingId, ownerKind, ownerId, scopeId, generation] = parsed as string[];
  if (scopeId !== from.quotaScopeId || generation !== from.accountGeneration) return undefined;
  return {
    deviceId,
    ownerKind,
    newKey: JSON.stringify([
      deviceId,
      sourceBindingId,
      ownerKind,
      ownerId,
      to.quotaScopeId,
      to.accountGeneration,
    ]),
  };
}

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
      CREATE TABLE IF NOT EXISTS quota_scopes (source TEXT PRIMARY KEY, scope TEXT NOT NULL, identity_digest TEXT, identity_state TEXT NOT NULL DEFAULT 'legacy', detach_probe_seq INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS quota_scopes_identity ON quota_scopes(identity_digest);
      CREATE TABLE IF NOT EXISTS quota_views (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_attempts (key TEXT PRIMARY KEY, attempted_at TEXT NOT NULL, allowed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_provenance (session_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_active_outcomes (scope_key TEXT PRIMARY KEY, failed INTEGER NOT NULL CHECK(failed IN (0,1)));`);
    this.ensureScopeColumns();
  }
  private ensureScopeColumns(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db.prepare('PRAGMA table_info(quota_scopes)').all();
      if (!columns.some((col) => col.name === 'identity_state')) {
        this.db.exec(
          "ALTER TABLE quota_scopes ADD COLUMN identity_state TEXT NOT NULL DEFAULT 'legacy'",
        );
      }
      if (!columns.some((col) => col.name === 'detach_probe_seq')) {
        this.db.exec(
          'ALTER TABLE quota_scopes ADD COLUMN detach_probe_seq INTEGER NOT NULL DEFAULT 0',
        );
      }
      // An older broker can keep writing the original four columns after a daemon upgrade.
      // Fire on each such probe, even if the values are unchanged. Counter-only writes never match.
      this.db.exec(`
        UPDATE quota_scopes SET identity_state='verified'
          WHERE identity_digest IS NOT NULL AND identity_state='legacy';
        CREATE TRIGGER IF NOT EXISTS quota_scopes_detach_insert
        AFTER INSERT ON quota_scopes
        WHEN NEW.identity_state = 'detached' AND NEW.detach_probe_seq = 0
        BEGIN
          UPDATE quota_scopes SET detach_probe_seq = 1 WHERE source = NEW.source;
        END;
        CREATE TRIGGER IF NOT EXISTS quota_scopes_detach_update
        AFTER UPDATE OF scope, identity_digest, identity_state ON quota_scopes
        WHEN NEW.identity_state = 'detached' OR OLD.detach_probe_seq != 0
        BEGIN
          UPDATE quota_scopes SET detach_probe_seq =
            CASE WHEN NEW.identity_state = 'detached' THEN OLD.detach_probe_seq + 1 ELSE 0 END
            WHERE source = NEW.source;
        END;
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private scopeRow(source: string) {
    return this.db
      .prepare('SELECT scope, identity_digest, identity_state FROM quota_scopes WHERE source = ?')
      .get(source);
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
  private deleteStaleViewsForDetached(
    source: string,
    scope: LocalQuotaScope,
    exclusiveToSource: boolean,
  ): void {
    const derivedBinding = derivedRuntimeBindingId(source);
    const rows = this.db.prepare('SELECT key, value FROM quota_views').all();
    const remove = this.db.prepare('DELETE FROM quota_views WHERE key=?');
    for (const row of rows) {
      const view = quotaViewSchema.parse(JSON.parse(String(row.value)));
      if (
        view.target.quotaScopeId !== scope.quotaScopeId ||
        view.target.accountGeneration !== scope.accountGeneration
      ) {
        continue;
      }
      if (exclusiveToSource || (derivedBinding && view.target.sourceBindingId === derivedBinding)) {
        remove.run(String(row.key));
      }
    }
  }
  private upsertLatestAttemptInTx(key: string, attemptedAt: string, allowedAt: string): void {
    const existing = this.nextAllowed(key);
    const effectiveAllowed =
      existing && Date.parse(existing) > Date.parse(allowedAt) ? existing : allowedAt;
    this.db
      .prepare(
        'INSERT INTO quota_attempts(key,attempted_at,allowed_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET attempted_at=excluded.attempted_at,allowed_at=excluded.allowed_at',
      )
      .run(key, attemptedAt, effectiveAllowed);
  }
  /**
   * When a legacy row (`identity_state = 'legacy'`) converges onto an already-upgraded
   * sibling's shared scope, independently migrate its views, cooldown attempts, and active
   * outcomes in the same transaction so persisted facts survive even when `quota_views` is empty.
   */
  private migrateLegacyScopeFacts(from: LocalQuotaScope, to: LocalQuotaScope): void {
    if (from.quotaScopeId === to.quotaScopeId && from.accountGeneration === to.accountGeneration) {
      return;
    }
    const viewRows = this.db.prepare('SELECT key, value FROM quota_views').all();
    for (const row of viewRows) {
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
      // Guard against overwriting an already-fresher target snapshot at the same key.
      const existingAtKey = this.read(String(row.key));
      if (
        !existingAtKey ||
        !sameTarget(existingAtKey.target, nextTarget) ||
        snapshotObservedMs(migrated) >= snapshotObservedMs(existingAtKey)
      ) {
        this.db
          .prepare('UPDATE quota_views SET value=? WHERE key=?')
          .run(JSON.stringify(migrated), String(row.key));
      }
    }

    // Independently migrate cooldown leases regardless of whether `quota_views` has a row yet.
    const attemptRows = this.db
      .prepare('SELECT key, attempted_at, allowed_at FROM quota_attempts')
      .all() as Array<{ key?: string; attempted_at?: string; allowed_at?: string }>;
    for (const row of attemptRows) {
      if (!row.key || !row.attempted_at || !row.allowed_at) continue;
      const remapped = remapFlightKeyScope(row.key, from, to);
      if (!remapped) continue;
      this.upsertLatestAttemptInTx(remapped.newKey, row.attempted_at, row.allowed_at);
      if (remapped.ownerKind === 'runtime') {
        this.upsertLatestAttemptInTx(
          runtimePoolKeyFor(remapped.deviceId, to),
          row.attempted_at,
          row.allowed_at,
        );
      }
    }

    // Independently migrate active failure outcomes regardless of `quota_views`.
    const outcomeRows = this.db
      .prepare('SELECT scope_key, failed FROM quota_active_outcomes')
      .all() as Array<{ scope_key?: string; failed?: number }>;
    const insertOutcome = this.db.prepare(
      'INSERT OR IGNORE INTO quota_active_outcomes(scope_key,failed) VALUES(?,?)',
    );
    for (const row of outcomeRows) {
      if (!row.scope_key || (row.failed !== 0 && row.failed !== 1)) continue;
      const remapped = remapFlightKeyScope(row.scope_key, from, to);
      if (!remapped) continue;
      insertOutcome.run(remapped.newKey, row.failed);
    }
  }
  scope(source: string, accountIdentity?: string): LocalQuotaScope {
    const digest = accountDigest(accountIdentity);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.scopeRow(source);
      const previous = row ? quotaScopeSchema.parse(JSON.parse(String(row.scope))) : undefined;
      const previousDigest =
        row && row.identity_digest !== null && row.identity_digest !== undefined
          ? String(row.identity_digest)
          : undefined;
      const previousState: QuotaIdentityState =
        row?.identity_state === 'verified' || row?.identity_state === 'detached'
          ? row.identity_state
          : previousDigest !== undefined
            ? 'verified'
            : 'legacy';
      let scope: LocalQuotaScope;
      let nextDigest: string | null = digest ?? null;
      let nextState: QuotaIdentityState;
      if (digest === undefined) {
        if (previousState === 'verified') {
          // Previously verified account lost identity: detach durably, clear digest, rotate generation,
          // and purge stale views belonging to this source's prior verified scope.
          const shared = previous
            ? this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
            : false;
          if (previous) this.deleteStaleViewsForDetached(source, previous, !shared);
          const reuseScopeId = previous && !shared ? previous.quotaScopeId : randomUUID();
          scope = { quotaScopeId: reuseScopeId, accountGeneration: randomUUID() };
          nextDigest = null;
          nextState = 'detached';
        } else if (previousState === 'detached') {
          // Stay durably detached across process restarts until a verified identity returns.
          scope = previous ?? { quotaScopeId: randomUUID(), accountGeneration: randomUUID() };
          nextDigest = null;
          nextState = 'detached';
        } else {
          // Never bound to an accountIdentity (legacy/non-identity runtime).
          scope = previous ?? { quotaScopeId: randomUUID(), accountGeneration: randomUUID() };
          nextDigest = null;
          nextState = 'legacy';
        }
      } else if (previous && previousState === 'verified' && previousDigest === digest) {
        scope = previous;
        nextState = 'verified';
      } else {
        nextState = 'verified';
        if (previous && previousState === 'detached') {
          // Never inherit or migrate any view created while detached into a newly verified account.
          this.deleteStaleViewsForDetached(source, previous, true);
        }
        const peer = this.db
          .prepare(
            "SELECT scope FROM quota_scopes WHERE identity_state='verified' AND identity_digest=? AND source!=? ORDER BY rowid ASC LIMIT 1",
          )
          .get(digest, source);
        if (peer) {
          // Verified identical account identity across sources on this device converges to one shared pool.
          scope = quotaScopeSchema.parse(JSON.parse(String(peer.scope)));
          if (previous && previousState === 'legacy') {
            this.migrateLegacyScopeFacts(previous, scope);
          }
        } else if (
          previous &&
          previousState === 'legacy' &&
          !this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
        ) {
          // Legacy row upgrade (legacy -> verified): preserve durable scope & generation so existing snapshots survive.
          scope = previous;
        } else {
          // Account changed, re-login from detached, or brand new source.
          const reuseScopeId =
            previous &&
            previousState !== 'detached' &&
            !this.scopeIdUsedByOtherSource(previous.quotaScopeId, source)
              ? previous.quotaScopeId
              : randomUUID();
          scope = { quotaScopeId: reuseScopeId, accountGeneration: randomUUID() };
        }
      }
      this.db
        .prepare(
          `INSERT INTO quota_scopes(source,scope,identity_digest,identity_state)
           VALUES(?,?,?,?) ON CONFLICT(source) DO UPDATE SET
           scope=excluded.scope,identity_digest=excluded.identity_digest,
           identity_state=excluded.identity_state`,
        )
        .run(source, JSON.stringify(scope), nextDigest, nextState);
      this.db.exec('COMMIT');
      return scope;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Durable detachment state for a source key (survives daemon restarts). */
  isDetached(source: string): boolean {
    const row = this.db
      .prepare('SELECT identity_state FROM quota_scopes WHERE source=?')
      .get(source) as { identity_state?: string } | undefined;
    return row?.identity_state === 'detached';
  }
  /** Whether a concrete `(quotaScopeId, accountGeneration)` belongs to a durably detached source. */
  isScopeDetached(scope: LocalQuotaScope): boolean {
    const rows = this.db
      .prepare("SELECT scope FROM quota_scopes WHERE identity_state='detached'")
      .all();
    for (const row of rows) {
      const parsed = quotaScopeSchema.parse(JSON.parse(String(row.scope)));
      if (
        parsed.quotaScopeId === scope.quotaScopeId &&
        parsed.accountGeneration === scope.accountGeneration
      ) {
        return true;
      }
    }
    return false;
  }
  /** Whether a runtime `sourceBindingId` currently maps to a durably detached scope row. */
  isBindingDetached(sourceBindingId: string, owner: QuotaOwner): boolean {
    return this.detachedProbeSeq(sourceBindingId, owner) !== undefined;
  }
  /** Counts explicit logout probes since detachment, including probes by another process. */
  detachedProbeSeq(sourceBindingId: string, owner: QuotaOwner): number | undefined {
    if (owner.kind !== 'runtime') return undefined;
    const prefix = owner.agent + ':';
    const rows = this.db
      .prepare("SELECT source,detach_probe_seq FROM quota_scopes WHERE identity_state='detached'")
      .iterate();
    for (const row of rows) {
      const source = String(row.source);
      if (source.startsWith(prefix) && derivedRuntimeBindingId(source) === sourceBindingId) {
        return Number(row.detach_probe_seq);
      }
    }
    return undefined;
  }
  /** Recheck a runtime's cached identity without reattaching a logged-out or switched account. */
  peekVerifiedScope(source: string, accountIdentity?: string): LocalQuotaScope | undefined {
    const row = this.scopeRow(source);
    if (!row || row.identity_state === 'detached') return undefined;
    if (
      accountIdentity !== undefined &&
      (row.identity_state !== 'verified' || row.identity_digest !== accountDigest(accountIdentity))
    ) {
      return undefined;
    }
    return quotaScopeSchema.parse(JSON.parse(String(row.scope)));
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
