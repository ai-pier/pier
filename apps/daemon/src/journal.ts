import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  PierMcpAccess,
  IssuedSessionGrant,
  Operation,
  Receipt,
  ReplySettings,
  TurnDelivery,
  SessionGrantSummary,
  SessionMcpProvider,
  SessionShare,
  SessionVisibility,
  ShareMode,
} from '@ai-pier/core';
import { isPermissionModeWithinCeiling, PierError, shareIdPattern } from '@ai-pier/core';
import { accessTokenKey, pierDatabase, requirePrivateStateDirectory } from '@ai-pier/core/local';

interface Entry {
  session: string;
  digest: string;
  state: Operation['state'];
  result: string | null;
  created: string;
  cwd: string;
  kind: Operation['kind'];
}
const journalEvents = channel('ai-pier.operation');
const unconfirmed = {
  code: 'delivery_unknown',
  message: '投递已停止，未取得最终回执。请核对原会话。',
  status: 409,
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const accessLinkLifetimeMs = 10 * 60 * 1000;
const browserGrantLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const generatedPasswordKey = 'generated-password-verifier';
export const accessLinkPattern = '^[A-Za-z0-9_-]{43}$';
export const shareTokenLifetimeMs = 7 * 24 * 60 * 60 * 1000;
export interface ShareGrant {
  shareId: string;
  sessionId: string;
  mode: ShareMode;
  grantId?: string;
  subject?: string;
}
export interface StoredSessionShare extends SessionShare {
  verifier: string;
}
export interface SessionPermissionLock {
  sessionId: string;
  maxPermissionMode: string;
  lockedAt: string;
}
export interface SessionIsolationMetadata {
  sessionId: string;
  visibility: SessionVisibility;
  ephemeral: boolean;
  delegatedOwnerId?: string;
  updatedAt: string;
}
export class SendJournal {
  private readonly db: DatabaseSync;
  private readonly locks: string;
  private closed = false;
  readonly token: string;
  readonly directory: string;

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
        state TEXT NOT NULL, result TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS session_mcp (
        source TEXT NOT NULL, native_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','read-write')),
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_providers (
        source TEXT NOT NULL, native_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        PRIMARY KEY(source,native_id)
      );
      CREATE TABLE IF NOT EXISTS session_permissions (
        session_id TEXT PRIMARY KEY,
        permission_mode TEXT NOT NULL,
        updated_at TEXT NOT NULL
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
      CREATE INDEX IF NOT EXISTS sends_submitted ON sends(session) WHERE state='submitted';`);
    this.db
      .prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)')
      .run(accessTokenKey, randomBytes(32).toString('base64url'));
    this.token = this.db.prepare('SELECT value FROM settings WHERE key=?').get(accessTokenKey)!
      .value as string;
    this.initializePassword();
  }

  private deriveGeneratedPassword() {
    return createHmac('sha256', this.token)
      .update('ai-pier/generated-password/v1')
      .digest('base64url')
      .slice(0, 20);
  }

  private initializePassword() {
    if (this.passwordVerifier()) return;
    const salt = randomBytes(16).toString('base64url');
    const derived = scryptSync(this.deriveGeneratedPassword(), salt, 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const verifier = salt + ':' + derived.toString('base64url');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.passwordVerifier()) {
        this.db.prepare('INSERT INTO password_auth VALUES (1,?)').run(verifier);
        this.db
          .prepare('INSERT INTO settings(key,value) VALUES (?,?)')
          .run(generatedPasswordKey, verifier);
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
      .get(generatedPasswordKey);
    return row ? this.deriveGeneratedPassword() : undefined;
  }

  sessionMcp(source: string, servers: SessionMcpProvider['servers']): SessionMcpProvider {
    const read = this.db.prepare('SELECT access FROM session_mcp WHERE source=? AND native_id=?');
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO session_mcp(source,native_id,access) VALUES(?,?,?)',
    );
    return {
      servers,
      access(nativeId) {
        return read.get(source, nativeId)?.access as PierMcpAccess | undefined;
      },
      remember(nativeId, access) {
        write.run(source, nativeId, access);
      },
    };
  }

  sessionProviders(source: string) {
    const read = this.db.prepare(
      'SELECT provider_id FROM session_providers WHERE source=? AND native_id=?',
    );
    const write = this.db.prepare(
      'INSERT OR REPLACE INTO session_providers(source,native_id,provider_id) VALUES(?,?,?)',
    );
    const remove = this.db.prepare('DELETE FROM session_providers WHERE source=? AND native_id=?');
    return {
      assigned(nativeId: string) {
        return read.get(source, nativeId)?.provider_id as string | undefined;
      },
      remember(nativeId: string, providerId: string) {
        if (!providerId || providerId === 'native') remove.run(source, nativeId);
        else write.run(source, nativeId, providerId);
      },
    };
  }

  rememberSessionPermissionMode(sessionId: string, mode: string) {
    const id = sessionId.trim();
    const permissionMode = mode.trim();
    if (!id || !permissionMode) return;
    const lock = this.sessionPermissionLock(id);
    if (lock && !isPermissionModeWithinCeiling(permissionMode, lock.maxPermissionMode)) return;
    this.db
      .prepare(
        'INSERT OR REPLACE INTO session_permissions(session_id,permission_mode,updated_at) VALUES(?,?,?)',
      )
      .run(id, permissionMode, new Date().toISOString());
  }

  sessionPermissionMode(sessionId: string): string | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    return this.db
      .prepare('SELECT permission_mode FROM session_permissions WHERE session_id=?')
      .get(id)?.permission_mode as string | undefined;
  }

  /**
   * Persist an unbreakable per-session permission mode ceiling.
   * Once locked, the ceiling can never be raised or cleared (only kept or tightened).
   */
  lockSessionPermissionMode(sessionId: string, maxPermissionMode: string): SessionPermissionLock {
    const id = sessionId.trim();
    const mode = maxPermissionMode.trim();
    if (!id || !mode) {
      throw new PierError('invalid_request', '会话标识和权限上限模式不能为空。', 400);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(
          'SELECT max_permission_mode, locked_at FROM session_permission_locks WHERE session_id=?',
        )
        .get(id) as { max_permission_mode: string; locked_at: string } | undefined;
      if (existing) {
        if (!isPermissionModeWithinCeiling(mode, existing.max_permission_mode)) {
          throw new PierError(
            'permission_locked',
            '该会话已锁定权限上限，无法解除或提高权限等级。',
            403,
          );
        }
        if (mode === existing.max_permission_mode) {
          this.db.exec('COMMIT');
          return {
            sessionId: id,
            maxPermissionMode: existing.max_permission_mode,
            lockedAt: existing.locked_at,
          };
        }
        const now = new Date().toISOString();
        this.db
          .prepare(
            'UPDATE session_permission_locks SET max_permission_mode=?, locked_at=? WHERE session_id=?',
          )
          .run(mode, now, id);
        this.db
          .prepare(
            'INSERT OR REPLACE INTO session_permissions(session_id,permission_mode,updated_at) VALUES(?,?,?)',
          )
          .run(id, mode, now);
        this.db.exec('COMMIT');
        return { sessionId: id, maxPermissionMode: mode, lockedAt: now };
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          'INSERT INTO session_permission_locks(session_id,max_permission_mode,locked_at) VALUES(?,?,?)',
        )
        .run(id, mode, now);
      this.db.exec('COMMIT');
      return { sessionId: id, maxPermissionMode: mode, lockedAt: now };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  sessionPermissionLock(sessionId: string): SessionPermissionLock | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const row = this.db
      .prepare(
        'SELECT session_id, max_permission_mode, locked_at FROM session_permission_locks WHERE session_id=?',
      )
      .get(id) as
      | { session_id: string; max_permission_mode: string; locked_at: string }
      | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      maxPermissionMode: row.max_permission_mode,
      lockedAt: row.locked_at,
    };
  }

  allSessionPermissionLocks(): Map<string, SessionPermissionLock> {
    const rows = this.db
      .prepare('SELECT session_id, max_permission_mode, locked_at FROM session_permission_locks')
      .all() as Array<{ session_id: string; max_permission_mode: string; locked_at: string }>;
    const out = new Map<string, SessionPermissionLock>();
    for (const row of rows) {
      out.set(row.session_id, {
        sessionId: row.session_id,
        maxPermissionMode: row.max_permission_mode,
        lockedAt: row.locked_at,
      });
    }
    return out;
  }

  /** Persist host-side session visibility, ephemeral flag, and delegated owner without touching native transcripts. */
  setSessionIsolation(
    sessionId: string,
    input: {
      visibility?: SessionVisibility;
      ephemeral?: boolean;
      delegatedOwnerId?: string;
    },
  ): SessionIsolationMetadata {
    const id = sessionId.trim();
    if (!id) throw new PierError('invalid_request', '会话标识不能为空。', 400);
    const visibility: SessionVisibility = input.visibility === 'hidden' ? 'hidden' : 'normal';
    const ephemeral = input.ephemeral === true;
    const delegatedOwnerId = input.delegatedOwnerId?.trim() || undefined;
    if (delegatedOwnerId && delegatedOwnerId.length > 256) {
      throw new PierError('invalid_request', 'delegatedOwnerId 过长。', 400);
    }
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_isolation(session_id, visibility, ephemeral, delegated_owner_id, updated_at)
         VALUES(?,?,?,?,?)`,
      )
      .run(id, visibility, ephemeral ? 1 : 0, delegatedOwnerId ?? null, updatedAt);
    return {
      sessionId: id,
      visibility,
      ephemeral,
      ...(delegatedOwnerId && { delegatedOwnerId }),
      updatedAt,
    };
  }

  sessionIsolation(sessionId: string): SessionIsolationMetadata | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const row = this.db
      .prepare(
        'SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at FROM session_isolation WHERE session_id=?',
      )
      .get(id) as
      | {
          session_id: string;
          visibility: SessionVisibility;
          ephemeral: number;
          delegated_owner_id: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      visibility: row.visibility,
      ephemeral: row.ephemeral === 1,
      ...(row.delegated_owner_id && { delegatedOwnerId: row.delegated_owner_id }),
      updatedAt: row.updated_at,
    };
  }

  allSessionIsolations(): Map<string, SessionIsolationMetadata> {
    const rows = this.db
      .prepare(
        'SELECT session_id, visibility, ephemeral, delegated_owner_id, updated_at FROM session_isolation',
      )
      .all() as Array<{
      session_id: string;
      visibility: SessionVisibility;
      ephemeral: number;
      delegated_owner_id: string | null;
      updated_at: string;
    }>;
    const out = new Map<string, SessionIsolationMetadata>();
    for (const row of rows) {
      out.set(row.session_id, {
        sessionId: row.session_id,
        visibility: row.visibility,
        ephemeral: row.ephemeral === 1,
        ...(row.delegated_owner_id && { delegatedOwnerId: row.delegated_owner_id }),
        updatedAt: row.updated_at,
      });
    }
    return out;
  }

  issueAccessLink() {
    const invite = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('DELETE FROM access_links WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO access_links VALUES(?,?)')
      .run(hash(invite), now + accessLinkLifetimeMs);
    return invite;
  }

  redeemAccessLink(invite: string) {
    const result = this.db
      .prepare('DELETE FROM access_links WHERE digest=? AND expires>?')
      .run(hash(invite), Date.now());
    if (!result.changes)
      throw new PierError(
        'access_link_expired',
        '授权链接已使用或已过期，请打开新的授权链接。',
        410,
      );
    return this.token;
  }

  issueBrowserGrant() {
    const grant = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('DELETE FROM browser_grants WHERE expires<=?').run(now);
    this.db
      .prepare('INSERT INTO browser_grants VALUES (?,?)')
      .run(hash(grant), now + browserGrantLifetimeMs);
    return grant;
  }

  hasBrowserGrant(grant: string) {
    return !!this.db
      .prepare('SELECT 1 FROM browser_grants WHERE digest=? AND expires>?')
      .get(hash(grant), Date.now());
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
      this.db.prepare('DELETE FROM password_attempts WHERE at<=?').run(now - 15 * 60 * 1000);
      const count = Number(
        this.db.prepare('SELECT count(*) AS count FROM password_attempts').get()!.count,
      );
      if (count >= 20) throw new PierError('login_rate_limited', '尝试次数过多，请稍后再试。', 429);
      this.db.prepare('INSERT INTO password_attempts VALUES (?)').run(now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issuePasswordSession(verifier: string): string | undefined {
    const token = randomBytes(32).toString('base64url');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.passwordVerifier() !== verifier) {
        this.db.exec('ROLLBACK');
        return;
      }
      this.db.prepare('DELETE FROM password_sessions WHERE expires<=?').run(Date.now());
      this.db
        .prepare('INSERT INTO password_sessions VALUES (?,?)')
        .run(hash(token), Date.now() + browserGrantLifetimeMs);
      this.db.exec('COMMIT');
      return token;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasPasswordSession(token: string) {
    return (
      /^[A-Za-z0-9_-]{43}$/.test(token) &&
      !!this.db
        .prepare('SELECT 1 FROM password_sessions WHERE digest=? AND expires>?')
        .get(hash(token), Date.now())
    );
  }

  private toShare(row: {
    id: string;
    session_id: string;
    mode: string;
    expires: number | null;
    created_at: string;
  }): SessionShare {
    return {
      id: row.id,
      sessionId: row.session_id,
      mode: row.mode as ShareMode,
      expiresAt: row.expires === null ? null : new Date(row.expires).toISOString(),
      createdAt: row.created_at,
    };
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
    return rows.map((row) => this.toShare(row));
  }

  getSessionShare(shareId: string): StoredSessionShare | undefined {
    if (!shareIdPattern.test(shareId)) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, verifier, expires, created_at FROM session_shares WHERE id=? AND (expires IS NULL OR expires>?)',
      )
      .get(shareId, now) as unknown as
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
    return { ...this.toShare(row), verifier: row.verifier };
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

  issueShareSession(shareId: string, expectedVerifier: string) {
    if (!shareIdPattern.test(shareId)) return undefined;
    const token = randomBytes(32).toString('base64url');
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
      const tokenExpires =
        share.expires === null
          ? now + shareTokenLifetimeMs
          : Math.min(share.expires, now + shareTokenLifetimeMs);
      this.db
        .prepare(
          'INSERT INTO share_sessions(digest, share_id, session_id, mode, expires) VALUES (?,?,?,?,?)',
        )
        .run(hash(token), share.id, share.session_id, share.mode, tokenExpires);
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
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT ss.share_id, ss.session_id, ss.mode
         FROM share_sessions ss
         JOIN session_shares s ON s.id = ss.share_id
         WHERE ss.digest=? AND ss.expires>? AND (s.expires IS NULL OR s.expires>?)`,
      )
      .get(hash(token), now, now) as unknown as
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
    const ttlSeconds = options.ttlSeconds ?? 3600;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 30 * 86400) {
      throw new PierError('invalid_request', '授权有效期需在 60 秒至 30 天之间。', 400);
    }
    const subject = options.subject?.trim() || undefined;
    if (subject && subject.length > 256) {
      throw new PierError('invalid_request', '授权主体标识过长。', 400);
    }
    const grantId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const expiresMs = now + Math.trunc(ttlSeconds) * 1000;
    const createdAt = new Date(now).toISOString();
    this.db.prepare('DELETE FROM session_grants WHERE expires<=?').run(now);
    this.db
      .prepare(
        'INSERT INTO session_grants(id, digest, session_id, mode, subject, expires, created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(grantId, hash(token), sessionId, mode, subject ?? null, expiresMs, createdAt);
    return {
      grantId,
      token,
      sessionId,
      mode,
      ...(subject && { subject }),
      expiresAt: new Date(expiresMs).toISOString(),
      createdAt,
    };
  }

  resolveSessionGrant(token: string): ShareGrant | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const now = Date.now();
    const row = this.db
      .prepare(
        'SELECT id, session_id, mode, subject FROM session_grants WHERE digest=? AND expires>?',
      )
      .get(hash(token), now) as unknown as
      | { id: string; session_id: string; mode: ShareMode; subject: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      shareId: 'grant:' + row.id,
      grantId: row.id,
      sessionId: row.session_id,
      mode: row.mode,
      ...(row.subject ? { subject: row.subject } : {}),
    };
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
    return rows.map((row) => ({
      grantId: row.id,
      sessionId: row.session_id,
      mode: row.mode,
      ...(row.subject ? { subject: row.subject } : {}),
      expiresAt: new Date(row.expires).toISOString(),
      createdAt: row.created_at,
    }));
  }

  revokeSessionGrant(sessionId: string, grantId: string): boolean {
    const removed = this.db
      .prepare('DELETE FROM session_grants WHERE id=? AND session_id=?')
      .run(grantId, sessionId);
    return Number(removed.changes) > 0;
  }

  private find(id: string) {
    return this.db
      .prepare('SELECT session,digest,state,result,cwd,kind,created FROM sends WHERE id=?')
      .get(id) as unknown as Entry | undefined;
  }

  private trySessionLock(session: string) {
    const lock = new DatabaseSync(join(this.locks, hash(session) + '.sqlite'), { timeout: 0 });
    try {
      lock.exec('BEGIN IMMEDIATE');
      return lock;
    } catch (error) {
      lock.close();
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined;
      throw error;
    }
  }

  /** Only the holder of the session lock can prove that no prior dispatch is still running. */
  private settleUnowned(session: string) {
    const lost = this.db
      .prepare(
        `UPDATE sends SET state='unknown',result=?
      WHERE session=? AND state='submitted' RETURNING id`,
      )
      .all(JSON.stringify(unconfirmed), session);
    for (const { id } of lost)
      journalEvents.publish({
        session,
        operationId: id,
        state: 'unknown',
        reason: 'released_without_receipt',
      });
  }

  private observed(id: string, row: Entry) {
    if (row.state !== 'submitted') return row;
    const lock = this.trySessionLock(row.session);
    if (lock) {
      try {
        this.settleUnowned(row.session);
      } finally {
        lock.close();
      }
    }
    // The original dispatch may have committed its receipt since the first read.
    return this.find(id)!;
  }

  private recall(id: string, session: string, digest: string): Receipt | undefined {
    const saved = this.find(id);
    if (!saved) return;
    if (saved.session !== session || saved.digest !== digest)
      throw new PierError('request_conflict', '这个请求标识已用于另一次操作', 409);
    const row = this.observed(id, saved);
    if (row.state === 'completed') return JSON.parse(row.result!);
    if (row.state === 'failed' || row.state === 'unknown') {
      const saved = JSON.parse(row.result!);
      throw new PierError(saved.code, saved.message, saved.status);
    }
    throw new PierError(
      'delivery_unknown',
      '此请求已登记，尚无最终回执。请查看原会话核对送达情况',
      409,
    );
  }

  async dispatch(
    session: string,
    text: string,
    id: string,
    send: () => Promise<Receipt>,
    scope: {
      cwd: string;
      kind: Operation['kind'];
      delivery?: TurnDelivery;
      images?: { mediaType: string; sha256: string }[];
      settings?: ReplySettings;
      creation?: boolean;
      sourceSession?: string;
      pierMcp?: PierMcpAccess;
    },
  ): Promise<Receipt> {
    const digest = hash(
      JSON.stringify([
        scope.kind,
        text,
        ...(scope.delivery ? ['delivery', scope.delivery.mode, scope.delivery.turnId] : []),
        ...(scope.creation ? ['create', scope.cwd] : []),
        ...(scope.sourceSession ? ['fork', scope.sourceSession] : []),
        ...(scope.pierMcp ? [scope.pierMcp] : []),
        ...(scope.images?.length ? [scope.images] : []),
        ...(scope.settings
          ? [
              {
                model: scope.settings.model,
                effort: scope.settings.effort,
                ...(scope.settings.permissionMode && {
                  permissionMode: scope.settings.permissionMode,
                }),
                ...(scope.settings.provider && {
                  provider: scope.settings.provider,
                }),
              },
            ]
          : []),
      ]),
    );
    const saved = this.recall(id, session, digest);
    if (saved) return saved;

    // A SQLite write lock is owned by this connection and released by the OS on exit.
    // Each session gets its own lock; unrelated conversations can progress independently.
    const lock = this.trySessionLock(session);
    if (!lock) throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
    try {
      // Once a later dispatch owns the lock, earlier submitted rows belong to an ended dispatch.
      this.settleUnowned(session);
      // Cross-process uniqueness also applies when the same request id targets two sessions.
      const claim = this.db
        .prepare(
          "INSERT OR IGNORE INTO sends(id,session,cwd,kind,digest,state) VALUES(?,?,?,?,?,'submitted')",
        )
        .run(id, session, scope.cwd, scope.kind, digest);
      if (!claim.changes) return this.recall(id, session, digest)!;
      let receipt: Receipt;
      try {
        receipt = await send();
      } catch (cause) {
        const error =
          cause instanceof PierError
            ? cause
            : new PierError('delivery_unknown', '原生客户端未返回可确认的结果，请核对原会话', 502);
        this.db
          .prepare('UPDATE sends SET state=?, result=? WHERE id=?')
          .run(
            error.code === 'delivery_unknown' ? 'unknown' : 'failed',
            JSON.stringify({ code: error.code, message: error.message, status: error.status }),
            id,
          );
        throw error;
      }
      this.db
        .prepare("UPDATE sends SET state='completed', result=? WHERE id=?")
        .run(JSON.stringify(receipt), id);
      const targetSessionId = scope.creation ? receipt.sessionId : (receipt.sessionId ?? session);
      if (targetSessionId && scope.settings?.permissionMode) {
        this.rememberSessionPermissionMode(targetSessionId, scope.settings.permissionMode);
      }
      return receipt;
    } finally {
      lock.close();
    }
  }

  hasOperation(requestId: string) {
    return !!this.db.prepare('SELECT 1 FROM sends WHERE id=?').get(requestId);
  }

  operation(requestId: string, authorize?: (session: string, cwd: string) => void): Operation {
    const saved = this.find(requestId);
    if (!saved) throw new PierError('operation_not_found', '没有找到这次操作记录', 404);
    authorize?.(saved.session, saved.cwd);
    const row = this.observed(requestId, saved);
    const info: Operation = {
      requestId,
      sessionId: row.session,
      cwd: row.cwd,
      kind: row.kind,
      recordedAt: row.created.replace(' ', 'T') + 'Z',
      state: row.state,
    };
    if (row.result && row.state === 'completed') info.receipt = JSON.parse(row.result);
    if (row.result && (row.state === 'failed' || row.state === 'unknown'))
      info.error = JSON.parse(row.result);
    return info;
  }

  private attentionDismissalsKey(scope = 'admin') {
    return scope === 'admin' ? 'attention_dismissals' : `attention_dismissals:${scope}`;
  }

  attentionDismissals(scope = 'admin'): Record<string, string> {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(this.attentionDismissalsKey(scope)) as { value?: string } | undefined;
    if (!row?.value) return {};
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof k === 'string' && typeof v === 'string' && k && v) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  private saveAttentionDismissals(map: Record<string, string>, scope = 'admin') {
    const entries = Object.entries(map)
      .sort((a, b) => b[1].localeCompare(a[1]))
      .slice(0, 500);
    const trimmed = Object.fromEntries(entries);
    this.db
      .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
      .run(this.attentionDismissalsKey(scope), JSON.stringify(trimmed));
    return trimmed;
  }

  dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    scope = 'admin',
  ): Record<string, string> {
    const current = this.attentionDismissals(scope);
    for (const item of items) {
      if (!item.sessionId || !item.updatedAt) continue;
      const existing = current[item.sessionId];
      if (!existing || item.updatedAt > existing) {
        current[item.sessionId] = item.updatedAt;
      }
    }
    return this.saveAttentionDismissals(current, scope);
  }

  restoreAttention(sessionIds?: readonly string[], scope = 'admin'): Record<string, string> {
    if (!sessionIds || sessionIds.length === 0) {
      return this.saveAttentionDismissals({}, scope);
    }
    const current = this.attentionDismissals(scope);
    for (const id of sessionIds) {
      delete current[id];
    }
    return this.saveAttentionDismissals(current, scope);
  }

  ping(): boolean {
    if (this.closed) return false;
    try {
      return Boolean(this.db.prepare('SELECT 1 AS ok').get());
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint during shutdown.
    }
    this.db.close();
  }
}
