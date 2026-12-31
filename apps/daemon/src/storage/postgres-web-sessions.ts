import { hashSecret, TOKEN_43_REGEX } from './journal-logic.ts';
import type { PgRunner } from './postgres.ts';
import type { PostgresMigration, PostgresTableNames } from './postgres-schema.ts';
import {
  computeWebSessionRefreshTransition,
  mapWebSessionSummaryRow,
  prepareNewWebSession,
  WEB_SESSION_MAX_ACTIVE,
  WEB_SESSION_REVOKED_RETENTION_MS,
  type IssuedWebSession,
  type RefreshedWebSession,
  type ResolvedWebSessionAccess,
  type WebSessionAuthMethod,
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

export class PostgresWebSessionStore implements WebSessionStore {
  private readonly runner: PgRunner;
  private readonly tables: PostgresTableNames;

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
           access_expires, refresh_expires, revoked_at
         ) VALUES ($1, $2, NULL, NULL, $3, NULL, NULL, $4, $5, $6, $7, $8, $9, NULL)`,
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
                access_expires, refresh_expires, revoked_at
         FROM ${this.tables.webSessions}
         WHERE refresh_digest = $1 OR (prev_refresh_digest = $1 AND prev_grace_until > $2)
         LIMIT 1
         FOR UPDATE`,
        [digest, now],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      const transition = computeWebSessionRefreshTransition(row, digest, deviceLabel, now);
      if (!transition) return undefined;
      await tx.query(
        `UPDATE ${this.tables.webSessions}
         SET refresh_digest = $1,
             prev_refresh_digest = $2,
             prev_grace_until = $3,
             access_digest = $4,
             prev_access_digest = $5,
             prev_access_expires = $6,
             device_label = $7,
             last_used_at = $8,
             access_expires = $9,
             refresh_expires = $10
         WHERE id = $11 AND revoked_at IS NULL`,
        [
          transition.nextRefreshDigest,
          transition.prevRefreshDigest,
          transition.prevGraceUntil,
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
      return transition.result;
    });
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

  async revokeByRefresh(refreshToken: string): Promise<boolean> {
    if (!TOKEN_43_REGEX.test(refreshToken)) return false;
    const digest = hashSecret(refreshToken);
    const now = Date.now();
    const res = await this.runner.query<{ id: string }>(
      `UPDATE ${this.tables.webSessions}
       SET revoked_at = $1
       WHERE revoked_at IS NULL
         AND (refresh_digest = $2 OR (prev_refresh_digest = $2 AND prev_grace_until > $1))
       RETURNING id`,
      [now, digest],
    );
    return res.rows.length > 0;
  }

  async revokeByAccess(accessToken: string): Promise<boolean> {
    if (!TOKEN_43_REGEX.test(accessToken)) return false;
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
    return res.rows.length > 0;
  }

  async revokeById(sessionId: string): Promise<boolean> {
    const id = sessionId.trim();
    if (!id) return false;
    const res = await this.runner.query<{ id: string }>(
      `UPDATE ${this.tables.webSessions}
       SET revoked_at = $1
       WHERE id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [Date.now(), id],
    );
    return res.rows.length > 0;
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
