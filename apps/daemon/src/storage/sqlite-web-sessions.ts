import type { DatabaseSync } from 'node:sqlite';
import { hashSecret, TOKEN_43_REGEX } from './journal-logic.ts';
import {
  computeWebSessionRefreshTransition,
  mapWebSessionSummaryRow,
  prepareNewWebSession,
  WEB_SESSION_MAX_ACTIVE,
  WEB_SESSION_REFRESH_GRACE_MS,
  WEB_SESSION_REVOKED_RETENTION_MS,
  WebSessionGraceCache,
  type IssuedWebSession,
  type RefreshedWebSession,
  type ResolvedWebSessionAccess,
  type WebSessionAuthMethod,
  type WebSessionRefreshFailureKind,
  type WebSessionRow,
  type WebSessionStore,
  type WebSessionSummary,
  type WebSessionSummaryRow,
} from './web-session-logic.ts';

export function initSqliteWebSessionsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_sessions (
      id TEXT PRIMARY KEY,
      refresh_digest TEXT UNIQUE NOT NULL,
      prev_refresh_digest TEXT,
      prev_grace_until INTEGER,
      access_digest TEXT UNIQUE NOT NULL,
      prev_access_digest TEXT,
      prev_access_expires INTEGER,
      auth_method TEXT NOT NULL CHECK(auth_method IN ('invite','password','local_approval','migrated')),
      device_label TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      access_expires INTEGER NOT NULL,
      refresh_expires INTEGER NOT NULL,
      revoked_at INTEGER,
      refresh_confirmed INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS web_sessions_prev_refresh_idx
      ON web_sessions(prev_refresh_digest) WHERE prev_refresh_digest IS NOT NULL;
    CREATE INDEX IF NOT EXISTS web_sessions_prev_access_idx
      ON web_sessions(prev_access_digest) WHERE prev_access_digest IS NOT NULL;
    CREATE INDEX IF NOT EXISTS web_sessions_refresh_expires_idx
      ON web_sessions(refresh_expires);
  `);
  const cols = db.prepare('PRAGMA table_info(web_sessions)').all() as Array<{ name?: string }>;
  if (!cols.some((col) => col.name === 'refresh_confirmed')) {
    db.exec('ALTER TABLE web_sessions ADD COLUMN refresh_confirmed INTEGER NOT NULL DEFAULT 1');
  }
}

export class SqliteWebSessionStore implements WebSessionStore {
  private readonly db: DatabaseSync;
  private readonly runInTransaction: <T>(work: () => T) => T;
  private readonly graceCache = new WebSessionGraceCache();

  constructor(db: DatabaseSync, runInTransaction: <T>(work: () => T) => T) {
    this.db = db;
    this.runInTransaction = runInTransaction;
    initSqliteWebSessionsSchema(this.db);
  }

  private pruneInTx(nowMs: number): number {
    const revokedCutoff = nowMs - WEB_SESSION_REVOKED_RETENTION_MS;
    const removed = this.db
      .prepare(
        'DELETE FROM web_sessions WHERE refresh_expires <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)',
      )
      .run(nowMs, revokedCutoff);
    return Number(removed.changes);
  }

  async issue(authMethod: WebSessionAuthMethod, deviceLabel?: string): Promise<IssuedWebSession> {
    const now = Date.now();
    const prepared = prepareNewWebSession(authMethod, deviceLabel, now);
    return this.runInTransaction(() => {
      this.pruneInTx(now);
      this.db
        .prepare(
          `INSERT INTO web_sessions(
             id, refresh_digest, prev_refresh_digest, prev_grace_until,
             access_digest, prev_access_digest, prev_access_expires,
             auth_method, device_label, created_at, last_used_at,
             access_expires, refresh_expires, revoked_at, refresh_confirmed
           ) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, 1)`,
        )
        .run(
          prepared.session.sessionId,
          prepared.refreshDigest,
          prepared.accessDigest,
          prepared.session.authMethod,
          prepared.session.deviceLabel,
          prepared.createdAtMs,
          prepared.createdAtMs,
          prepared.accessExpiresMs,
          prepared.refreshExpiresMs,
        );
      // Enforce bounded active session storage by evicting the stalest excess rows.
      this.db
        .prepare(
          `DELETE FROM web_sessions
           WHERE revoked_at IS NULL
             AND id NOT IN (
               SELECT id FROM web_sessions
               WHERE revoked_at IS NULL
               ORDER BY last_used_at DESC, created_at DESC
               LIMIT ?
             )`,
        )
        .run(WEB_SESSION_MAX_ACTIVE);
      return prepared.session;
    });
  }

  async refresh(
    refreshToken: string,
    deviceLabel?: string,
  ): Promise<RefreshedWebSession | undefined> {
    if (!TOKEN_43_REGEX.test(refreshToken)) return undefined;
    const digest = hashSecret(refreshToken);
    const now = Date.now();
    return this.runInTransaction(() => {
      const row = this.db
        .prepare(
          `SELECT id, refresh_digest, prev_refresh_digest, prev_grace_until,
                  access_digest, prev_access_digest, prev_access_expires,
                  auth_method, device_label, created_at, last_used_at,
                  access_expires, refresh_expires, revoked_at, refresh_confirmed
           FROM web_sessions
           WHERE refresh_digest = ?
              OR (prev_refresh_digest = ? AND (prev_grace_until > ? OR refresh_confirmed = 0))
           LIMIT 1`,
        )
        .get(digest, digest, now) as unknown as WebSessionRow | undefined;
      if (!row) return undefined;
      const cachedGrace = this.graceCache.get(row.id, now);
      const transition = computeWebSessionRefreshTransition(
        row,
        digest,
        deviceLabel,
        now,
        cachedGrace,
      );
      if (!transition) return undefined;
      const confirmedInt = transition.nextRefreshConfirmed ? 1 : 0;
      if (transition.reusedAccess) {
        this.db
          .prepare(
            'UPDATE web_sessions SET last_used_at = ?, refresh_confirmed = ? WHERE id = ? AND revoked_at IS NULL',
          )
          .run(now, confirmedInt, row.id);
      } else {
        this.db
          .prepare(
            `UPDATE web_sessions
             SET refresh_digest = ?,
                 prev_refresh_digest = ?,
                 prev_grace_until = ?,
                 refresh_confirmed = ?,
                 access_digest = ?,
                 prev_access_digest = ?,
                 prev_access_expires = ?,
                 device_label = ?,
                 last_used_at = ?,
                 access_expires = ?,
                 refresh_expires = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .run(
            transition.nextRefreshDigest,
            transition.prevRefreshDigest,
            transition.prevGraceUntil,
            confirmedInt,
            transition.nextAccessDigest,
            transition.prevAccessDigest,
            transition.prevAccessExpires,
            transition.nextDeviceLabel,
            now,
            transition.nextAccessExpiresMs,
            transition.nextRefreshExpiresMs,
            row.id,
          );
        if (transition.prevGraceUntil !== null && transition.prevGraceUntil > now) {
          const cachedRefreshToken =
            transition.result.refreshToken ??
            (cachedGrace?.refreshDigest === transition.nextRefreshDigest
              ? cachedGrace.refreshToken
              : undefined);
          this.graceCache.set(
            row.id,
            {
              accessToken: transition.result.accessToken,
              accessDigest: transition.nextAccessDigest,
              accessExpiresMs: transition.nextAccessExpiresMs,
              ...(cachedRefreshToken
                ? {
                    refreshToken: cachedRefreshToken,
                    refreshDigest: transition.nextRefreshDigest,
                  }
                : {}),
              graceUntilMs: transition.prevGraceUntil,
            },
            now,
          );
        }
      }
      return transition.result;
    });
  }

  async inspectRefreshFailure(refreshToken: string): Promise<WebSessionRefreshFailureKind> {
    if (!TOKEN_43_REGEX.test(refreshToken)) return 'unknown';
    const digest = hashSecret(refreshToken);
    const now = Date.now();
    const matched = this.db
      .prepare(
        `SELECT revoked_at, refresh_expires
         FROM web_sessions
         WHERE refresh_digest = ? OR prev_refresh_digest = ?
         LIMIT 1`,
      )
      .get(digest, digest) as { revoked_at: number | null; refresh_expires: number } | undefined;
    if (matched) {
      if (matched.revoked_at === null && Number(matched.refresh_expires) > now) {
        return 'stale_rotation';
      }
      if (matched.revoked_at !== null) {
        const newerActive = this.db
          .prepare(
            `SELECT 1 AS ok
             FROM web_sessions
             WHERE revoked_at IS NULL
               AND refresh_expires > ?
               AND created_at >= ?
               AND created_at >= ?
             LIMIT 1`,
          )
          .get(now, Number(matched.revoked_at), now - WEB_SESSION_REFRESH_GRACE_MS) as
          | { ok?: number }
          | undefined;
        return newerActive?.ok === 1 ? 'stale_rotation' : 'revoked';
      }
      return 'expired';
    }

    const recentRotation = this.db
      .prepare(
        `SELECT 1 AS ok
         FROM web_sessions
         WHERE revoked_at IS NULL
           AND refresh_expires > ?
           AND (
             (prev_grace_until IS NOT NULL AND prev_grace_until > ?)
             OR (prev_refresh_digest IS NOT NULL AND last_used_at > ?)
           )
         LIMIT 1`,
      )
      .get(now, now, now - WEB_SESSION_REFRESH_GRACE_MS * 4) as { ok?: number } | undefined;
    return recentRotation?.ok === 1 ? 'stale_rotation' : 'unknown';
  }

  async isActive(sessionId: string): Promise<boolean> {
    const id = sessionId.trim();
    if (!id) return false;
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT 1 AS ok
         FROM web_sessions
         WHERE id = ? AND revoked_at IS NULL AND refresh_expires > ?
         LIMIT 1`,
      )
      .get(id, now) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  async resolveAccess(accessToken: string): Promise<ResolvedWebSessionAccess | undefined> {
    if (!TOKEN_43_REGEX.test(accessToken)) return undefined;
    const digest = hashSecret(accessToken);
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT id, auth_method
         FROM web_sessions
         WHERE revoked_at IS NULL
           AND refresh_expires > ?
           AND (
             (access_digest = ? AND access_expires > ?)
             OR (prev_access_digest = ? AND prev_access_expires > ?)
           )
         LIMIT 1`,
      )
      .get(now, digest, now, digest, now) as unknown as
      | { id: string; auth_method: WebSessionAuthMethod }
      | undefined;
    return row ? { id: row.id, authMethod: row.auth_method } : undefined;
  }

  async revokeByRefresh(refreshToken: string): Promise<string | undefined> {
    if (!TOKEN_43_REGEX.test(refreshToken)) return undefined;
    const digest = hashSecret(refreshToken);
    const now = Date.now();
    const row = this.db
      .prepare(
        `UPDATE web_sessions
         SET revoked_at = ?
         WHERE revoked_at IS NULL
           AND (
             refresh_digest = ?
             OR (prev_refresh_digest = ? AND (prev_grace_until > ? OR refresh_confirmed = 0))
           )
         RETURNING id`,
      )
      .get(now, digest, digest, now) as { id?: string } | undefined;
    if (row?.id) this.graceCache.delete(row.id);
    return row?.id;
  }

  async revokeByAccess(accessToken: string): Promise<string | undefined> {
    if (!TOKEN_43_REGEX.test(accessToken)) return undefined;
    const digest = hashSecret(accessToken);
    const now = Date.now();
    const row = this.db
      .prepare(
        `UPDATE web_sessions
         SET revoked_at = ?
         WHERE revoked_at IS NULL
           AND (
             (access_digest = ? AND access_expires > ?)
             OR (prev_access_digest = ? AND prev_access_expires > ?)
           )
         RETURNING id`,
      )
      .get(now, digest, now, digest, now) as { id?: string } | undefined;
    if (row?.id) this.graceCache.delete(row.id);
    return row?.id;
  }

  async revokeById(sessionId: string): Promise<string | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const row = this.db
      .prepare(
        'UPDATE web_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id',
      )
      .get(Date.now(), id) as { id?: string } | undefined;
    if (row?.id) this.graceCache.delete(row.id);
    return row?.id;
  }

  async list(currentSessionId?: string): Promise<WebSessionSummary[]> {
    const now = Date.now();
    this.pruneInTx(now);
    const rows = this.db
      .prepare(
        `SELECT id, auth_method, device_label, created_at, last_used_at, access_expires, refresh_expires
         FROM web_sessions
         WHERE revoked_at IS NULL AND refresh_expires > ?
         ORDER BY last_used_at DESC, created_at DESC`,
      )
      .all(now) as unknown as WebSessionSummaryRow[];
    return rows.map((row) => mapWebSessionSummaryRow(row, currentSessionId));
  }

  async pruneExpired(): Promise<number> {
    return this.runInTransaction(() => this.pruneInTx(Date.now()));
  }
}
