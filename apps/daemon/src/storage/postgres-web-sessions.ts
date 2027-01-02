import { hashSecret, TOKEN_43_REGEX } from './journal-logic.ts';
import type { PgRunner } from './postgres.ts';
import type { PostgresMigration, PostgresTableNames } from './postgres-schema.ts';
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

export function buildWebSessionsMigration(
  resolveTable: (rawSchema: string) => string,
): PostgresMigration {
  return {
    version: 23,
    name: '023_web_sessions',
    statements(rawSchema: string): readonly string[] {
      const table = resolveTable(rawSchema);
      return [
        `CREATE TABLE IF NOT EXISTS ${table} (
          id TEXT PRIMARY KEY,
          refresh_digest TEXT UNIQUE NOT NULL,
          prev_refresh_digest TEXT,
          prev_grace_until BIGINT,
          access_digest TEXT UNIQUE NOT NULL,
          prev_access_digest TEXT,
          prev_access_expires BIGINT,
          auth_method TEXT NOT NULL CHECK (auth_method IN ('invite', 'password', 'local_approval', 'migrated')),
          device_label TEXT NOT NULL DEFAULT '',
          created_at BIGINT NOT NULL,
          last_used_at BIGINT NOT NULL,
          access_expires BIGINT NOT NULL,
          refresh_expires BIGINT NOT NULL,
          revoked_at BIGINT
        )`,
        `CREATE INDEX IF NOT EXISTS pier_web_sessions_prev_refresh_idx
          ON ${table}(prev_refresh_digest) WHERE prev_refresh_digest IS NOT NULL`,
        `CREATE INDEX IF NOT EXISTS pier_web_sessions_prev_access_idx
          ON ${table}(prev_access_digest) WHERE prev_access_digest IS NOT NULL`,
        `CREATE INDEX IF NOT EXISTS pier_web_sessions_refresh_expires_idx
          ON ${table}(refresh_expires)`,
      ];
    },
  };
}

export function buildWebSessionsRefreshConfirmedMigration(
  resolveTable: (rawSchema: string) => string,
): PostgresMigration {
  return {
    version: 28,
    name: '028_web_sessions_refresh_confirmed',
    statements(rawSchema: string): readonly string[] {
      const table = resolveTable(rawSchema);
      return [
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS refresh_confirmed BOOLEAN NOT NULL DEFAULT TRUE`,
      ];
    },
  };
}

export class PostgresWebSessionStore implements WebSessionStore {
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;
  private readonly graceCache = new WebSessionGraceCache();

  constructor(runner: PgRunner, tables: PostgresTableNames) {
    this.runner = runner;
    this.tables = tables;
  }

  async issue(authMethod: WebSessionAuthMethod, deviceLabel?: string): Promise<IssuedWebSession> {
    const now = Date.now();
    const prepared = prepareNewWebSession(authMethod, deviceLabel, now);
    const revokedCutoff = now - WEB_SESSION_REVOKED_RETENTION_MS;
    return this.runner.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM ${this.tables.webSessions}
         WHERE refresh_expires <= $1 OR (revoked_at IS NOT NULL AND revoked_at <= $2)`,
        [now, revokedCutoff],
      );
      await tx.query(
        `INSERT INTO ${this.tables.webSessions} (
           id, refresh_digest, prev_refresh_digest, prev_grace_until,
           access_digest, prev_access_digest, prev_access_expires,
           auth_method, device_label, created_at, last_used_at,
           access_expires, refresh_expires, revoked_at, refresh_confirmed
         ) VALUES ($1, $2, NULL, NULL, $3, NULL, NULL, $4, $5, $6, $7, $8, $9, NULL, TRUE)`,
        [
          prepared.session.sessionId,
          prepared.refreshDigest,
          prepared.accessDigest,
          prepared.session.authMethod,
          prepared.session.deviceLabel,
          prepared.createdAtMs,
          prepared.createdAtMs,
          prepared.accessExpiresMs,
          prepared.refreshExpiresMs,
        ],
      );
      await tx.query(
        `DELETE FROM ${this.tables.webSessions}
         WHERE revoked_at IS NULL
           AND id NOT IN (
             SELECT id FROM ${this.tables.webSessions}
             WHERE revoked_at IS NULL
             ORDER BY last_used_at DESC, created_at DESC
             LIMIT $1
           )`,
        [WEB_SESSION_MAX_ACTIVE],
      );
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
    return this.runner.transaction(async (tx) => {
      const res = await tx.query<WebSessionRow>(
        `SELECT id, refresh_digest, prev_refresh_digest, prev_grace_until,
                access_digest, prev_access_digest, prev_access_expires,
                auth_method, device_label, created_at, last_used_at,
                access_expires, refresh_expires, revoked_at, refresh_confirmed
         FROM ${this.tables.webSessions}
         WHERE refresh_digest = $1
            OR (prev_refresh_digest = $1 AND (prev_grace_until > $2 OR refresh_confirmed = FALSE))
         LIMIT 1
         FOR UPDATE`,
        [digest, now],
      );
      const row = res.rows[0];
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
      if (transition.reusedAccess) {
        await tx.query(
          `UPDATE ${this.tables.webSessions}
           SET last_used_at = $1, refresh_confirmed = $2
           WHERE id = $3 AND revoked_at IS NULL`,
          [now, transition.nextRefreshConfirmed, row.id],
        );
      } else {
        await tx.query(
          `UPDATE ${this.tables.webSessions}
           SET refresh_digest = $1,
               prev_refresh_digest = $2,
               prev_grace_until = $3,
               refresh_confirmed = $4,
               access_digest = $5,
               prev_access_digest = $6,
               prev_access_expires = $7,
               device_label = $8,
               last_used_at = $9,
               access_expires = $10,
               refresh_expires = $11
           WHERE id = $12 AND revoked_at IS NULL`,
          [
            transition.nextRefreshDigest,
            transition.prevRefreshDigest,
            transition.prevGraceUntil,
            transition.nextRefreshConfirmed,
            transition.nextAccessDigest,
            transition.prevAccessDigest,
            transition.prevAccessExpires,
            transition.nextDeviceLabel,
            now,
            transition.nextAccessExpiresMs,
            transition.nextRefreshExpiresMs,
            row.id,
          ],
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
    const matchedRes = await this.runner.query<{
      revoked_at: number | string | null;
      refresh_expires: number | string;
    }>(
      `SELECT revoked_at, refresh_expires
       FROM ${this.tables.webSessions}
       WHERE refresh_digest = $1 OR prev_refresh_digest = $1
       LIMIT 1`,
      [digest],
    );
    const matched = matchedRes.rows[0];
    if (matched) {
      if (matched.revoked_at === null && Number(matched.refresh_expires) > now) {
        return 'stale_rotation';
      }
      if (matched.revoked_at !== null) {
        const newerRes = await this.runner.query<{ ok: number }>(
          `SELECT 1 AS ok
           FROM ${this.tables.webSessions}
           WHERE revoked_at IS NULL
             AND refresh_expires > $1
             AND created_at >= $2
             AND created_at >= $3
           LIMIT 1`,
          [now, Number(matched.revoked_at), now - WEB_SESSION_REFRESH_GRACE_MS],
        );
        return newerRes.rows.length > 0 ? 'stale_rotation' : 'revoked';
      }
      return 'expired';
    }

    const recentRes = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok
       FROM ${this.tables.webSessions}
       WHERE revoked_at IS NULL
         AND refresh_expires > $1
         AND (
           (prev_grace_until IS NOT NULL AND prev_grace_until > $1)
           OR (prev_refresh_digest IS NOT NULL AND last_used_at > $2)
         )
       LIMIT 1`,
      [now, now - WEB_SESSION_REFRESH_GRACE_MS * 4],
    );
    return recentRes.rows.length > 0 ? 'stale_rotation' : 'unknown';
  }

  async isActive(sessionId: string): Promise<boolean> {
    const id = sessionId.trim();
    if (!id) return false;
    const now = Date.now();
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok
       FROM ${this.tables.webSessions}
       WHERE id = $1 AND revoked_at IS NULL AND refresh_expires > $2
       LIMIT 1`,
      [id, now],
    );
    return res.rows.length > 0;
  }

  async resolveAccess(accessToken: string): Promise<ResolvedWebSessionAccess | undefined> {
    if (!TOKEN_43_REGEX.test(accessToken)) return undefined;
    const digest = hashSecret(accessToken);
    const now = Date.now();
    const res = await this.runner.query<{ id: string; auth_method: WebSessionAuthMethod }>(
      `SELECT id, auth_method
       FROM ${this.tables.webSessions}
       WHERE revoked_at IS NULL
         AND refresh_expires > $1
         AND (
           (access_digest = $2 AND access_expires > $1)
           OR (prev_access_digest = $2 AND prev_access_expires > $1)
         )
       LIMIT 1`,
      [now, digest],
    );
    const row = res.rows[0];
    return row ? { id: row.id, authMethod: row.auth_method } : undefined;
  }

  async revokeByRefresh(refreshToken: string): Promise<string | undefined> {
    if (!TOKEN_43_REGEX.test(refreshToken)) return undefined;
    const digest = hashSecret(refreshToken);
    const now = Date.now();
    const res = await this.runner.query<{ id: string }>(
      `UPDATE ${this.tables.webSessions}
       SET revoked_at = $1
       WHERE revoked_at IS NULL
         AND (
           refresh_digest = $2
           OR (prev_refresh_digest = $2 AND (prev_grace_until > $1 OR refresh_confirmed = FALSE))
         )
       RETURNING id`,
      [now, digest],
    );
    const id = res.rows[0]?.id;
    if (id) this.graceCache.delete(id);
    return id;
  }

  async revokeByAccess(accessToken: string): Promise<string | undefined> {
    if (!TOKEN_43_REGEX.test(accessToken)) return undefined;
    const digest = hashSecret(accessToken);
    const now = Date.now();
    const res = await this.runner.query<{ id: string }>(
      `UPDATE ${this.tables.webSessions}
       SET revoked_at = $1
       WHERE revoked_at IS NULL
         AND (
           (access_digest = $2 AND access_expires > $1)
           OR (prev_access_digest = $2 AND prev_access_expires > $1)
         )
       RETURNING id`,
      [now, digest],
    );
    const id = res.rows[0]?.id;
    if (id) this.graceCache.delete(id);
    return id;
  }

  async revokeById(sessionId: string): Promise<string | undefined> {
    const id = sessionId.trim();
    if (!id) return undefined;
    const res = await this.runner.query<{ id: string }>(
      `UPDATE ${this.tables.webSessions}
       SET revoked_at = $1
       WHERE id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [Date.now(), id],
    );
    const revokedId = res.rows[0]?.id;
    if (revokedId) this.graceCache.delete(revokedId);
    return revokedId;
  }

  async list(currentSessionId?: string): Promise<WebSessionSummary[]> {
    const now = Date.now();
    const revokedCutoff = now - WEB_SESSION_REVOKED_RETENTION_MS;
    await this.runner.query(
      `DELETE FROM ${this.tables.webSessions}
       WHERE refresh_expires <= $1 OR (revoked_at IS NOT NULL AND revoked_at <= $2)`,
      [now, revokedCutoff],
    );
    const res = await this.runner.query<WebSessionSummaryRow>(
      `SELECT id, auth_method, device_label, created_at, last_used_at, access_expires, refresh_expires
       FROM ${this.tables.webSessions}
       WHERE revoked_at IS NULL AND refresh_expires > $1
       ORDER BY last_used_at DESC, created_at DESC`,
      [now],
    );
    return res.rows.map((row) => mapWebSessionSummaryRow(row, currentSessionId));
  }

  async pruneExpired(): Promise<number> {
    const now = Date.now();
    const revokedCutoff = now - WEB_SESSION_REVOKED_RETENTION_MS;
    const res = await this.runner.query(
      `DELETE FROM ${this.tables.webSessions}
       WHERE refresh_expires <= $1 OR (revoked_at IS NOT NULL AND revoked_at <= $2)`,
      [now, revokedCutoff],
    );
    return res.rowCount ?? 0;
  }
}
