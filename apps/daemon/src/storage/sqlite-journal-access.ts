import { migrateSessionProviderQuotaScope } from './session-provider-provenance.ts';
import {
  SessionLockToucher,
  startStaleSessionLockPruner,
  type StaleSessionLockPrunerHandle,
} from './session-lock-prune.ts';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  IssuedSessionGrant,
  SessionGrantSummary,
  SessionShare,
  ShareMode,
} from '@ai-pier/core';
import { PierError, shareIdPattern } from '@ai-pier/core';
import { accessTokenKey, pierDatabase, requirePrivateStateDirectory } from '@ai-pier/core/local';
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
import type { IssuedShareSession, ShareGrant, StoredSessionShare } from './types.ts';
import { initSqliteInputBindingSchema } from './input-binding/sqlite-store.ts';
import { SqliteWebSessionStore } from './sqlite-web-sessions.ts';
import type { WebSessionStore } from './web-session-logic.ts';

/** Add the optimistic-concurrency revision used to guard permission preference writeback. */
export function migrateSessionPermissionRevision(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(session_permissions)').all();
    if (!columns.some((column) => column.name === 'revision'))
      db.exec('ALTER TABLE session_permissions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Add per-claim ownership token to sends so transient releases cannot delete a newer claim. */
export function migrateSendsClaimToken(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(sends)').all();
    if (!columns.some((column) => column.name === 'claim_token'))
      db.exec('ALTER TABLE sends ADD COLUMN claim_token TEXT');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Add delivery_mode and principal_id to sends for structured 409 send_in_progress metadata. */
export function migrateSendsActiveOperationMeta(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(sends)').all();
    if (!columns.some((column) => column.name === 'delivery_mode'))
      db.exec('ALTER TABLE sends ADD COLUMN delivery_mode TEXT');
    if (!columns.some((column) => column.name === 'principal_id'))
      db.exec('ALTER TABLE sends ADD COLUMN principal_id TEXT');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export abstract class SqliteJournalAccess {
  protected readonly db: DatabaseSync;
  protected readonly locks: string;
  protected readonly lockPruner: StaleSessionLockPrunerHandle;
  protected readonly lockToucher = new SessionLockToucher();
  readonly token: string;
  readonly directory: string;
  readonly webSessions: WebSessionStore;

  protected transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row?.value as string | undefined;
  }

  updateSetting(key: string, update: (value?: string) => string): string {
    return this.transaction(() => {
      const value = update(this.readSetting(key));
      this.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run(key, value);
      return value;
    });
  }

  constructor(dir: string) {
    this.directory = dir;
    this.locks = join(dir, 'locks');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    requirePrivateStateDirectory(dir);
    mkdirSync(this.locks, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, pierDatabase));
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access_links (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_grants (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS password_auth (id INTEGER PRIMARY KEY CHECK(id=1), verifier TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS password_sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS password_attempts (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_shares (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        verifier TEXT NOT NULL,
        expires INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS session_shares_session ON session_shares(session_id);
      CREATE TABLE IF NOT EXISTS share_sessions (
        digest TEXT PRIMARY KEY,
        share_id TEXT NOT NULL REFERENCES session_shares(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS share_sessions_share ON share_sessions(share_id);
      CREATE TABLE IF NOT EXISTS session_grants (
        id TEXT PRIMARY KEY,
        digest TEXT UNIQUE NOT NULL,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('read-only','reply')),
        subject TEXT,
        expires INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS session_grants_session ON session_grants(session_id);
      CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, session TEXT NOT NULL, cwd TEXT NOT NULL, kind TEXT NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL, result TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, claim_token TEXT, delivery_mode TEXT, principal_id TEXT);
      CREATE TABLE IF NOT EXISTS session_mcp (
        source TEXT NOT NULL, native_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','read-write')),
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_providers (
        source TEXT NOT NULL, native_id TEXT NOT NULL, provider_id TEXT NOT NULL, quota_scope TEXT,
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_permissions (
        session_id TEXT PRIMARY KEY,
        permission_mode TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS session_permission_locks (
        session_id TEXT PRIMARY KEY,
        max_permission_mode TEXT NOT NULL,
        locked_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_isolation (
        session_id TEXT PRIMARY KEY,
        visibility TEXT NOT NULL DEFAULT 'normal' CHECK(visibility IN ('normal','hidden')),
        ephemeral INTEGER NOT NULL DEFAULT 0 CHECK(ephemeral IN (0, 1)),
        delegated_owner_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_titles (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_message_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        owner_id TEXT,
        seq INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','dispatching','delivered','cancelled','failed')),
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_message_queue_session_status_seq
        ON session_message_queue(session_id, status, seq);
      CREATE INDEX IF NOT EXISTS session_message_queue_status_updated
        ON session_message_queue(status, updated_at);
      CREATE INDEX IF NOT EXISTS sends_submitted ON sends(session) WHERE state='submitted';`);
    migrateSessionProviderQuotaScope(this.db);
    migrateSessionPermissionRevision(this.db);
    migrateSendsClaimToken(this.db);
    migrateSendsActiveOperationMeta(this.db);
    initSqliteInputBindingSchema(this.db);
    this.webSessions = new SqliteWebSessionStore(this.db, (work) => this.transaction(work));
    this.db
      .prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)')
      .run(accessTokenKey, generateOpaqueToken());
    this.token = this.db.prepare('SELECT value FROM settings WHERE key=?').get(accessTokenKey)!
      .value as string;
    this.lockPruner = startStaleSessionLockPruner(this.locks);
  }

  protected initializePassword() {
    if (this.passwordVerifier()) return;
    const verifier = createPasswordVerifier(deriveGeneratedPassword(this.token));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.passwordVerifier()) {
        this.db.prepare('INSERT INTO password_auth VALUES (1,?)').run(verifier);
        this.db
          .prepare('INSERT INTO settings(key,value) VALUES (?,?)')
          .run(GENERATED_PASSWORD_KEY, verifier);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  generatedPassword(): string | undefined {
    const row = this.db
      .prepare(
        'SELECT 1 FROM settings s JOIN password_auth p ON s.value=p.verifier WHERE s.key=? AND p.id=1',
      )
      .get(GENERATED_PASSWORD_KEY);
    return row ? deriveGeneratedPassword(this.token) : undefined;
  }

  issueAccessLink() {
    const invite = generateOpaqueToken();
    const now = Date.now();
    this.db.prepare('DELETE FROM access_links WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO access_links VALUES(?,?)')
      .run(hashSecret(invite), now + ACCESS_LINK_LIFETIME_MS);
    return invite;
  }

  redeemAccessLink(invite: string) {
    const result = this.db
      .prepare('DELETE FROM access_links WHERE digest=? AND expires>?')
      .run(hashSecret(invite), Date.now());
    if (!result.changes)
      throw new PierError(
        'access_link_expired',
        '授权链接已使用或已过期，请打开新的授权链接。',
        410,
      );
    return this.token;
  }

  issueBrowserGrant() {
    const grant = generateOpaqueToken();
    const now = Date.now();
    this.db.prepare('DELETE FROM browser_grants WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO browser_grants VALUES (?,?)')
      .run(hashSecret(grant), now + BROWSER_GRANT_LIFETIME_MS);
    return grant;
  }

  hasBrowserGrant(grant: string) {
    return !!this.db
      .prepare('SELECT 1 FROM browser_grants WHERE digest=? AND expires>?')
      .get(hashSecret(grant), Date.now());
  }

  consumeBrowserGrant(grant: string): boolean {
    if (!TOKEN_43_REGEX.test(grant)) return false;
    const removed = this.db
      .prepare('DELETE FROM browser_grants WHERE digest=? AND expires>?')
      .run(hashSecret(grant), Date.now());
    return Number(removed.changes) > 0;
  }

  passwordVerifier(): string | undefined {
    return this.db.prepare('SELECT verifier FROM password_auth WHERE id=1').get()?.verifier as
      | string
      | undefined;
  }

  takePasswordAttempt() {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM password_attempts WHERE at<=?')
        .run(now - PASSWORD_ATTEMPT_WINDOW_MS);
      const count = Number(
        this.db.prepare('SELECT count(*) AS count FROM password_attempts').get()!.count,
      );
      if (count >= MAX_PASSWORD_ATTEMPTS)
        throw new PierError('login_rate_limited', '尝试次数过多，请稍后再试。', 429);
      this.db.prepare('INSERT INTO password_attempts VALUES (?)').run(now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issuePasswordSession(verifier: string): string | undefined {
    const token = generateOpaqueToken();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.passwordVerifier() !== verifier) {
        this.db.exec('ROLLBACK');
        return;
      }
      const now = Date.now();
      this.db.prepare('DELETE FROM password_sessions WHERE expires<=?').run(now);
      this.db
        .prepare('INSERT INTO password_sessions VALUES (?,?)')
        .run(hashSecret(token), now + BROWSER_GRANT_LIFETIME_MS);
      this.db.exec('COMMIT');
      return token;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasPasswordSession(token: string) {
    return (
      TOKEN_43_REGEX.test(token) &&
      !!this.db
        .prepare('SELECT 1 FROM password_sessions WHERE digest=? AND expires>?')
        .get(hashSecret(token), Date.now())
    );
  }

  consumePasswordSession(token: string): boolean {
    if (!TOKEN_43_REGEX.test(token)) return false;
    const removed = this.db
      .prepare('DELETE FROM password_sessions WHERE digest=? AND expires>?')
      .run(hashSecret(token), Date.now());
    return Number(removed.changes) > 0;
  }

  createSessionShare(
    sessionId: string,
    mode: ShareMode,
    verifier: string,
    expiresAtMs: number | null,
  ): SessionShare {
    const id = randomBytes(16).toString('base64url');
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO session_shares(id, session_id, mode, verifier, expires, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(id, sessionId, mode, verifier, expiresAtMs, createdAt);
    return {
      id,
      sessionId,
      mode,
      expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
      createdAt,
    };
  }

  listSessionShares(sessionId: string): SessionShare[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM session_shares WHERE expires IS NOT NULL AND expires<=?').run(now);
    const rows = this.db
      .prepare(
        'SELECT id, session_id, mode, expires, created_at FROM session_shares WHERE session_id=? ORDER BY created_at DESC',
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      session_id: string;
      mode: string;
      expires: number | null;
      created_at: string;
    }>;
    return rows.map((row) => mapSessionShareRow(row));
  }

  getSessionShare(shareId: string): StoredSessionShare | undefined {
    if (!shareIdPattern.test(shareId)) return undefined;
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, verifier, expires, created_at FROM session_shares WHERE id=? AND (expires IS NULL OR expires>?)',
      )
      .get(shareId, Date.now()) as unknown as
      | {
          id: string;
          session_id: string;
          mode: string;
          verifier: string;
          expires: number | null;
          created_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return { ...mapSessionShareRow(row), verifier: row.verifier };
  }

  updateSessionSharePassword(sessionId: string, shareId: string, verifier: string): boolean {
    if (!shareIdPattern.test(shareId)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db
        .prepare(
          'UPDATE session_shares SET verifier=? WHERE id=? AND session_id=? AND (expires IS NULL OR expires>?)',
        )
        .run(verifier, shareId, sessionId, Date.now());
      if (!updated.changes) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE share_id=?').run(shareId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  revokeSessionShare(sessionId: string, shareId: string): boolean {
    if (!shareIdPattern.test(shareId)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const target = this.db
        .prepare('SELECT 1 FROM session_shares WHERE id=? AND session_id=?')
        .get(shareId, sessionId);
      if (!target) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE share_id=?').run(shareId);
      const removed = this.db
        .prepare('DELETE FROM session_shares WHERE id=? AND session_id=?')
        .run(shareId, sessionId);
      this.db.exec('COMMIT');
      return Number(removed.changes) > 0;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issueShareSession(shareId: string, expectedVerifier: string): IssuedShareSession | undefined {
    if (!shareIdPattern.test(shareId)) return undefined;
    const token = generateOpaqueToken();
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const share = this.db
        .prepare(
          'SELECT id, session_id, mode, verifier, expires FROM session_shares WHERE id=? AND (expires IS NULL OR expires>?)',
        )
        .get(shareId, now) as unknown as
        | {
            id: string;
            session_id: string;
            mode: ShareMode;
            verifier: string;
            expires: number | null;
          }
        | undefined;
      if (!share || share.verifier !== expectedVerifier) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      this.db.prepare('DELETE FROM share_sessions WHERE expires<=?').run(now);
      const tokenExpires = computeShareTokenExpiry(share.expires, now);
      this.db
        .prepare(
          'INSERT INTO share_sessions(digest, share_id, session_id, mode, expires) VALUES (?,?,?,?,?)',
        )
        .run(hashSecret(token), share.id, share.session_id, share.mode, tokenExpires);
      this.db.exec('COMMIT');
      return {
        token,
        sessionId: share.session_id,
        mode: share.mode,
        expiresAt: share.expires === null ? null : new Date(share.expires).toISOString(),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveShareSession(token: string): ShareGrant | undefined {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT ss.share_id, ss.session_id, ss.mode
         FROM share_sessions ss
         JOIN session_shares s ON s.id = ss.share_id
         WHERE ss.digest=? AND ss.expires>? AND (s.expires IS NULL OR s.expires>?)`,
      )
      .get(hashSecret(token), now, now) as unknown as
      | { share_id: string; session_id: string; mode: ShareMode }
      | undefined;
    if (row) return { shareId: row.share_id, sessionId: row.session_id, mode: row.mode };
    return this.resolveSessionGrant(token);
  }

  /** Issue a passwordless, short-lived single-session capability token for trusted host embedding. */
  issueSessionGrant(
    sessionId: string,
    mode: ShareMode = 'read-only',
    options: { ttlSeconds?: number; subject?: string } = {},
  ): IssuedSessionGrant {
    const now = Date.now();
    const prepared = prepareSessionGrant(sessionId, mode, options, now);
    this.db.prepare('DELETE FROM session_grants WHERE expires<=?').run(now);
    this.db
      .prepare(
        'INSERT INTO session_grants(id, digest, session_id, mode, subject, expires, created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(
        prepared.grant.grantId,
        prepared.digest,
        sessionId,
        mode,
        prepared.subject,
        prepared.expiresMs,
        prepared.grant.createdAt,
      );
    return prepared.grant;
  }

  resolveSessionGrant(token: string): ShareGrant | undefined {
    if (!TOKEN_43_REGEX.test(token)) return undefined;
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, subject FROM session_grants WHERE digest=? AND expires>?',
      )
      .get(hashSecret(token), Date.now()) as unknown as
      | { id: string; session_id: string; mode: ShareMode; subject: string | null }
      | undefined;
    return row ? mapShareGrantFromSessionGrantRow(row) : undefined;
  }

  listSessionGrants(sessionId: string): SessionGrantSummary[] {
    const now = Date.now();
    this.db.prepare('DELETE FROM session_grants WHERE expires<=?').run(now);
    const rows = this.db
      .prepare(
        'SELECT id, session_id, mode, subject, expires, created_at FROM session_grants WHERE session_id=? ORDER BY created_at DESC',
      )
      .all(sessionId) as unknown as Array<{
      id: string;
      session_id: string;
      mode: ShareMode;
      subject: string | null;
      expires: number;
      created_at: string;
    }>;
    return rows.map((row) => mapSessionGrantSummaryRow(row));
  }

  revokeSessionGrant(sessionId: string, grantId: string): boolean {
    const removed = this.db
      .prepare('DELETE FROM session_grants WHERE id=? AND session_id=?')
      .run(grantId, sessionId);
    return Number(removed.changes) > 0;
  }
}
