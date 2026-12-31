import { randomBytes } from 'node:crypto';
import type {
  IssuedSessionGrant,
  SessionGrantSummary,
  SessionShare,
  ShareMode,
} from '@ai-pier/core';
import { PierError, shareIdPattern } from '@ai-pier/core';
import {
  ACCESS_LINK_LIFETIME_MS,
  BROWSER_GRANT_LIFETIME_MS,
  computeShareTokenExpiry,
  createPasswordVerifier,
  deriveGeneratedPassword,
  GENERATED_PASSWORD_KEY,
  generateOpaqueToken,
  hashSecret,
  mapSessionGrantSummaryRow,
  mapSessionShareRow,
  mapShareGrantFromSessionGrantRow,
  MAX_PASSWORD_ATTEMPTS,
  PASSWORD_ATTEMPT_WINDOW_MS,
  prepareSessionGrant,
  TOKEN_43_REGEX,
} from './journal-logic.ts';
import { advisoryLockKey, type PostgresTableNames } from './postgres-schema.ts';
import type { PgRunner } from './postgres.ts';
import type { IssuedShareSession, ShareGrant, StoredSessionShare } from './types.ts';
import { PostgresWebSessionStore } from './postgres-web-sessions.ts';
import type { WebSessionStore } from './web-session-logic.ts';

/**
 * PostgreSQL persistence for Hub access auth, one-time access links, browser grants,
 * password sessions/attempts, password-protected session shares, and SessionGrant capability tokens.
 */
export abstract class PostgresJournalAccess {
  protected readonly runner: PgRunner;
  protected readonly tables: PostgresTableNames;
  readonly webSessions: WebSessionStore;

  constructor(runner: PgRunner, tables: PostgresTableNames) {
    this.runner = runner;
    this.tables = tables;
    this.webSessions = new PostgresWebSessionStore(runner, tables);
  }

  abstract get token(): string;

  async readSetting(key: string): Promise<string | undefined> {
    const row = await this.runner.query<{ value: string }>(
      `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
      [key],
    );
    return row.rows[0]?.value;
  }

  async updateSetting(key: string, update: (value?: string) => string): Promise<string> {
    return this.runner.transaction(async (tx) => {
      // The lock also serializes the first write, when the setting has no row yet.
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        advisoryLockKey(this.tables.journalSettings, key),
      ]);
      const row = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.journalSettings} WHERE key = $1`,
        [key],
      );
      const value = update(row.rows[0]?.value);
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, value],
      );
      return value;
    });
  }

  protected async initializePassword(): Promise<void> {
    if (await this.passwordVerifier()) return;
    const verifier = createPasswordVerifier(deriveGeneratedPassword(this.token));
    const lockKey = advisoryLockKey('ai-pier:password-init', this.tables.schema);
    await this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      const existing = await tx.query<{ verifier: string }>(
        `SELECT verifier FROM ${this.tables.passwordAuth} WHERE id = 1`,
      );
      if (existing.rows.length > 0) return;
      await tx.query(`INSERT INTO ${this.tables.passwordAuth} (id, verifier) VALUES (1, $1)`, [
        verifier,
      ]);
      await tx.query(
        `INSERT INTO ${this.tables.journalSettings} (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [GENERATED_PASSWORD_KEY, verifier],
      );
    });
  }

  async generatedPassword(): Promise<string | undefined> {
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok
         FROM ${this.tables.journalSettings} s
         JOIN ${this.tables.passwordAuth} p ON s.value = p.verifier
        WHERE s.key = $1 AND p.id = 1`,
      [GENERATED_PASSWORD_KEY],
    );
    return res.rows.length > 0 ? deriveGeneratedPassword(this.token) : undefined;
  }

  async issueAccessLink(): Promise<string> {
    const invite = generateOpaqueToken();
    const now = Date.now();
    await this.runner.query(`DELETE FROM ${this.tables.accessLinks} WHERE expires <= $1`, [now]);
    await this.runner.query(
      `INSERT INTO ${this.tables.accessLinks} (digest, expires) VALUES ($1, $2)`,
      [hashSecret(invite), now + ACCESS_LINK_LIFETIME_MS],
    );
    return invite;
  }

  async redeemAccessLink(invite: string): Promise<string> {
    const res = await this.runner.query<{ digest: string }>(
      `DELETE FROM ${this.tables.accessLinks} WHERE digest = $1 AND expires > $2 RETURNING digest`,
      [hashSecret(invite), Date.now()],
    );
    if (res.rows.length === 0) {
      throw new PierError(
        'access_link_expired',
        '授权链接已使用或已过期，请打开新的授权链接。',
        410,
      );
    }
    return this.token;
  }

  async issueBrowserGrant(): Promise<string> {
    const grant = generateOpaqueToken();
    const now = Date.now();
    await this.runner.query(`DELETE FROM ${this.tables.browserGrants} WHERE expires <= $1`, [now]);
    await this.runner.query(
      `INSERT INTO ${this.tables.browserGrants} (digest, expires) VALUES ($1, $2)`,
      [hashSecret(grant), now + BROWSER_GRANT_LIFETIME_MS],
    );
    return grant;
  }

  async hasBrowserGrant(grant: string): Promise<boolean> {
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tables.browserGrants} WHERE digest = $1 AND expires > $2`,
      [hashSecret(grant), Date.now()],
    );
    return res.rows.length > 0;
  }

  async consumeBrowserGrant(grant: string): Promise<boolean> {
    if (!TOKEN_43_REGEX.test(grant)) return false;
    const res = await this.runner.query<{ digest: string }>(
      `DELETE FROM ${this.tables.browserGrants} WHERE digest = $1 AND expires > $2 RETURNING digest`,
      [hashSecret(grant), Date.now()],
    );
    return res.rows.length > 0;
  }

  async passwordVerifier(): Promise<string | undefined> {
    const res = await this.runner.query<{ verifier: string }>(
      `SELECT verifier FROM ${this.tables.passwordAuth} WHERE id = 1`,
    );
    return res.rows[0]?.verifier;
  }

  async takePasswordAttempt(): Promise<void> {
    const now = Date.now();
    const lockKey = advisoryLockKey('ai-pier:password-attempts', this.tables.schema);
    await this.runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
      await tx.query(`DELETE FROM ${this.tables.passwordAttempts} WHERE at <= $1`, [
        now - PASSWORD_ATTEMPT_WINDOW_MS,
      ]);
      const countRes = await tx.query<{ count: string | number }>(
        `SELECT count(*) AS count FROM ${this.tables.passwordAttempts}`,
      );
      if (Number(countRes.rows[0]?.count ?? 0) >= MAX_PASSWORD_ATTEMPTS) {
        throw new PierError('login_rate_limited', '尝试次数过多，请稍后再试。', 429);
      }
      await tx.query(`INSERT INTO ${this.tables.passwordAttempts} (at) VALUES ($1)`, [now]);
    });
  }

  async issuePasswordSession(verifier: string): Promise<string | undefined> {
    const token = generateOpaqueToken();
    const now = Date.now();
    return this.runner.transaction(async (tx) => {
      const current = await tx.query<{ verifier: string }>(
        `SELECT verifier FROM ${this.tables.passwordAuth} WHERE id = 1 FOR SHARE`,
      );
      if (current.rows[0]?.verifier !== verifier) return undefined;
      await tx.query(`DELETE FROM ${this.tables.passwordSessions} WHERE expires <= $1`, [now]);
      await tx.query(
        `INSERT INTO ${this.tables.passwordSessions} (digest, expires) VALUES ($1, $2)`,
        [hashSecret(token), now + BROWSER_GRANT_LIFETIME_MS],
      );
      return token;
    });
  }

  async hasPasswordSession(token: string): Promise<boolean> {
    if (!TOKEN_43_REGEX.test(token)) return false;
    const res = await this.runner.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tables.passwordSessions} WHERE digest = $1 AND expires > $2`,
      [hashSecret(token), Date.now()],
    );
    return res.rows.length > 0;
  }

  async consumePasswordSession(token: string): Promise<boolean> {
    if (!TOKEN_43_REGEX.test(token)) return false;
    const res = await this.runner.query<{ digest: string }>(
      `DELETE FROM ${this.tables.passwordSessions} WHERE digest = $1 AND expires > $2 RETURNING digest`,
      [hashSecret(token), Date.now()],
    );
    return res.rows.length > 0;
  }

  async createSessionShare(
    sessionId: string,
    mode: ShareMode,
    verifier: string,
    expiresAtMs: number | null,
  ): Promise<SessionShare> {
    const id = randomBytes(16).toString('base64url');
    const createdAt = new Date().toISOString();
    await this.runner.query(
      `INSERT INTO ${this.tables.sessionShares} (id, session_id, mode, verifier, expires, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, sessionId, mode, verifier, expiresAtMs, createdAt],
    );
    return {
      id,
      sessionId,
      mode,
      expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
      createdAt,
    };
  }

  async listSessionShares(sessionId: string): Promise<SessionShare[]> {
    const now = Date.now();
    await this.runner.query(
      `DELETE FROM ${this.tables.sessionShares} WHERE expires IS NOT NULL AND expires <= $1`,
      [now],
    );
    const res = await this.runner.query<{
      id: string;
      session_id: string;
      mode: string;
      expires: string | number | null;
      created_at: string;
    }>(
      `SELECT id, session_id, mode, expires, created_at
         FROM ${this.tables.sessionShares}
        WHERE session_id = $1
        ORDER BY created_at DESC`,
      [sessionId],
    );
    return res.rows.map((row) => mapSessionShareRow(row));
  }

  async getSessionShare(shareId: string): Promise<StoredSessionShare | undefined> {
    if (!shareIdPattern.test(shareId)) return undefined;
    const res = await this.runner.query<{
      id: string;
      session_id: string;
      mode: string;
      verifier: string;
      expires: string | number | null;
      created_at: string;
    }>(
      `SELECT id, session_id, mode, verifier, expires, created_at
         FROM ${this.tables.sessionShares}
        WHERE id = $1 AND (expires IS NULL OR expires > $2)`,
      [shareId, Date.now()],
    );
    const row = res.rows[0];
    return row ? { ...mapSessionShareRow(row), verifier: row.verifier } : undefined;
  }

  async updateSessionSharePassword(
    sessionId: string,
    shareId: string,
    verifier: string,
  ): Promise<boolean> {
    if (!shareIdPattern.test(shareId)) return false;
    return this.runner.transaction(async (tx) => {
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.tables.sessionShares}
            SET verifier = $1
          WHERE id = $2 AND session_id = $3 AND (expires IS NULL OR expires > $4)
         RETURNING id`,
        [verifier, shareId, sessionId, Date.now()],
      );
      if (updated.rows.length === 0) return false;
      await tx.query(`DELETE FROM ${this.tables.shareSessions} WHERE share_id = $1`, [shareId]);
      return true;
    });
  }

  async revokeSessionShare(sessionId: string, shareId: string): Promise<boolean> {
    if (!shareIdPattern.test(shareId)) return false;
    return this.runner.transaction(async (tx) => {
      const target = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.tables.sessionShares} WHERE id = $1 AND session_id = $2 FOR UPDATE`,
        [shareId, sessionId],
      );
      if (target.rows.length === 0) return false;
      await tx.query(`DELETE FROM ${this.tables.shareSessions} WHERE share_id = $1`, [shareId]);
      const removed = await tx.query<{ id: string }>(
        `DELETE FROM ${this.tables.sessionShares} WHERE id = $1 AND session_id = $2 RETURNING id`,
        [shareId, sessionId],
      );
      return removed.rows.length > 0;
    });
  }

  async issueShareSession(
    shareId: string,
    expectedVerifier: string,
  ): Promise<IssuedShareSession | undefined> {
    if (!shareIdPattern.test(shareId)) return undefined;
    const token = generateOpaqueToken();
    const now = Date.now();
    return this.runner.transaction(async (tx) => {
      const shareRes = await tx.query<{
        id: string;
        session_id: string;
        mode: ShareMode;
        verifier: string;
        expires: string | number | null;
      }>(
        `SELECT id, session_id, mode, verifier, expires
           FROM ${this.tables.sessionShares}
          WHERE id = $1 AND (expires IS NULL OR expires > $2)
          FOR SHARE`,
        [shareId, now],
      );
      const share = shareRes.rows[0];
      if (!share || share.verifier !== expectedVerifier) return undefined;
      const shareExpiresMs = share.expires === null ? null : Number(share.expires);
      await tx.query(`DELETE FROM ${this.tables.shareSessions} WHERE expires <= $1`, [now]);
      const tokenExpires = computeShareTokenExpiry(shareExpiresMs, now);
      await tx.query(
        `INSERT INTO ${this.tables.shareSessions} (digest, share_id, session_id, mode, expires)
         VALUES ($1, $2, $3, $4, $5)`,
        [hashSecret(token), share.id, share.session_id, share.mode, tokenExpires],
      );
      return {
        token,
        sessionId: share.session_id,
        mode: share.mode,
        expiresAt: shareExpiresMs === null ? null : new Date(shareExpiresMs).toISOString(),
      };
    });
  }

  async resolveShareSession(token: string): Promise<ShareGrant | undefined> {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const now = Date.now();
    const res = await this.runner.query<{
      share_id: string;
      session_id: string;
      mode: ShareMode;
    }>(
      `SELECT ss.share_id, ss.session_id, ss.mode
         FROM ${this.tables.shareSessions} ss
         JOIN ${this.tables.sessionShares} s ON s.id = ss.share_id
        WHERE ss.digest = $1 AND ss.expires > $2 AND (s.expires IS NULL OR s.expires > $2)`,
      [hashSecret(token), now],
    );
    const row = res.rows[0];
    if (row) return { shareId: row.share_id, sessionId: row.session_id, mode: row.mode };
    return this.resolveSessionGrant(token);
  }

  async issueSessionGrant(
    sessionId: string,
    mode: ShareMode = 'read-only',
    options: { ttlSeconds?: number; subject?: string } = {},
  ): Promise<IssuedSessionGrant> {
    const now = Date.now();
    const prepared = prepareSessionGrant(sessionId, mode, options, now);
    await this.runner.query(`DELETE FROM ${this.tables.sessionGrants} WHERE expires <= $1`, [now]);
    await this.runner.query(
      `INSERT INTO ${this.tables.sessionGrants}
         (id, digest, session_id, mode, subject, expires, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        prepared.grant.grantId,
        prepared.digest,
        sessionId,
        mode,
        prepared.subject,
        prepared.expiresMs,
        prepared.grant.createdAt,
      ],
    );
    return prepared.grant;
  }

  async resolveSessionGrant(token: string): Promise<ShareGrant | undefined> {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const res = await this.runner.query<{
      id: string;
      session_id: string;
      mode: string;
      subject: string | null;
    }>(
      `SELECT id, session_id, mode, subject
         FROM ${this.tables.sessionGrants}
        WHERE digest = $1 AND expires > $2`,
      [hashSecret(token), Date.now()],
    );
    return res.rows[0] ? mapShareGrantFromSessionGrantRow(res.rows[0]) : undefined;
  }

  async listSessionGrants(sessionId: string): Promise<SessionGrantSummary[]> {
    const now = Date.now();
    await this.runner.query(`DELETE FROM ${this.tables.sessionGrants} WHERE expires <= $1`, [now]);
    const res = await this.runner.query<{
      id: string;
      session_id: string;
      mode: string;
      subject: string | null;
      expires: string | number;
      created_at: string;
    }>(
      `SELECT id, session_id, mode, subject, expires, created_at
         FROM ${this.tables.sessionGrants}
        WHERE session_id = $1
        ORDER BY created_at DESC`,
      [sessionId],
    );
    return res.rows.map((row) => mapSessionGrantSummaryRow(row));
  }

  async revokeSessionGrant(sessionId: string, grantId: string): Promise<boolean> {
    const res = await this.runner.query<{ id: string }>(
      `DELETE FROM ${this.tables.sessionGrants} WHERE id = $1 AND session_id = $2 RETURNING id`,
      [grantId, sessionId],
    );
    return res.rows.length > 0;
  }
}
