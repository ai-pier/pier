import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import {
  DEFAULT_ACTION_TTL_MS,
  DEFAULT_LONG_TURN_THRESHOLD_MS,
  DEFAULT_PAIR_CODE_TTL_MS,
  defaultNotifyPreferences,
  maskSecretIdentifier,
  mergeNotifyPreferences,
  normalizeBackgroundSubject,
  notifyPrincipalKey,
  type FeishuBindingPublic,
  type FeishuDispatchTarget,
  type NotifyCategory,
  type NotifyPreferences,
  type NotifyPreferencesPatch,
  type WebPushSubscriptionPublic,
} from './model.ts';

export const notifyDatabase = 'notify.sqlite';

export interface StoredWebPushSubscription {
  id: string;
  principalId: string;
  endpoint: string;
  endpointHash: string;
  endpointHost: string;
  p256dh: string;
  auth: string;
  userAgent?: string;
  active: boolean;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFeishuBinding {
  principalId: string;
  appId: string;
  tenantKey: string;
  openId: string;
  subject: PluginSubject;
  defaultTarget?: FeishuDispatchTarget;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFeishuThread {
  messageId: string;
  rootId?: string;
  principalId: string;
  sessionId: string;
  category: string;
  createdAt: string;
}

export interface StoredFeishuAction {
  actionId: string;
  principalId: string;
  appId: string;
  tenantKey: string;
  openId: string;
  kind: 'approval' | 'question' | 'escalation';
  sessionId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'claimed' | 'succeeded' | 'failed' | 'expired';
  selectedIndex?: number;
  selectedValue?: string;
  requestId?: string;
  resultSummary?: string;
  expiresAt: number;
  createdAt: string;
  updatedAt: string;
}

export interface DedupeMarkInput {
  principalId: string;
  category: NotifyCategory;
  dedupeKey: string;
  suppressed: boolean;
}

function previewEndpoint(endpoint: string, host: string): string {
  const suffix = endpoint.length > 8 ? endpoint.slice(-6) : '';
  return suffix ? `https://${host}/...${suffix}` : `https://${host}`;
}

export function hashEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

function generatePairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `PIER-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

export class NotifyStore {
  readonly dir: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly defaultThresholdMs: number;
  private inTransaction = false;
  private closed = false;

  constructor(
    stateDir: string,
    options: { now?: () => number; defaultLongTurnThresholdMs?: number } = {},
  ) {
    this.dir = join(stateDir, 'plugins', 'notify');
    this.now = options.now ?? (() => Date.now());
    this.defaultThresholdMs = options.defaultLongTurnThresholdMs ?? DEFAULT_LONG_TURN_THRESHOLD_MS;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      /* ignore chmod errors on non-POSIX filesystems */
    }
    const dbPath = join(this.dir, notifyDatabase);
    this.db = new DatabaseSync(dbPath);
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      /* ignore chmod errors */
    }
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        principal_id TEXT PRIMARY KEY,
        subject_json TEXT NOT NULL,
        prefs_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS web_push_subscriptions (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        endpoint_hash TEXT NOT NULL,
        endpoint_host TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(principal_id, endpoint_hash)
      );

      CREATE TABLE IF NOT EXISTS feishu_pair_codes (
        code TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        subject_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feishu_bindings (
        principal_id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL,
        open_id TEXT NOT NULL,
        subject_json TEXT NOT NULL,
        default_target_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(app_id, tenant_key, open_id)
      );

      CREATE TABLE IF NOT EXISTS dedupe_marks (
        principal_id TEXT NOT NULL,
        category TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        suppressed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY(principal_id, category, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        category TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        external_message_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(principal_id, channel, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS feishu_threads (
        message_id TEXT PRIMARY KEY,
        root_id TEXT,
        principal_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        category TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_threads_root ON feishu_threads(root_id);

      CREATE TABLE IF NOT EXISTS feishu_inbound_messages (
        message_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feishu_actions (
        action_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL,
        open_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        session_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        selected_index INTEGER,
        selected_value TEXT,
        request_id TEXT,
        result_summary TEXT,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* best-effort checkpoint during shutdown */
    }
    this.db.close();
  }

  readSecretFile<T>(filename: string): T | undefined {
    const file = join(this.dir, filename);
    if (!existsSync(file)) return undefined;
    const raw = readFileSync(file, 'utf8');
    return JSON.parse(raw) as T;
  }

  writeSecretFile(filename: string, data: object): void {
    const file = join(this.dir, filename);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* ignore */
    }
    renameSync(tmp, file);
  }

  getWatchCursor(): { epoch: string; cursor: number } | undefined {
    const row = this.db.prepare('SELECT value FROM kv_state WHERE key=?').get('watch_cursor') as
      | { value?: string }
      | undefined;
    if (!row?.value) return undefined;
    try {
      const parsed = JSON.parse(row.value) as { epoch?: unknown; cursor?: unknown };
      if (typeof parsed.epoch === 'string' && typeof parsed.cursor === 'number') {
        return { epoch: parsed.epoch, cursor: parsed.cursor };
      }
    } catch {
      /* ignore corrupt cursor */
    }
    return undefined;
  }

  setWatchCursor(epoch: string, cursor: number): void {
    this.db
      .prepare(
        `INSERT INTO kv_state(key, value) VALUES('watch_cursor', ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(JSON.stringify({ epoch, cursor }));
  }

  hasDedupeMark(principalId: string, category: NotifyCategory, dedupeKey: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM dedupe_marks WHERE principal_id=? AND category=? AND dedupe_key=?')
        .get(principalId, category, dedupeKey),
    );
  }

  tryInsertDedupeMark(mark: DedupeMarkInput): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO dedupe_marks(principal_id, category, dedupe_key, suppressed, created_at)
         VALUES(?, ?, ?, ?, ?)`,
      )
      .run(mark.principalId, mark.category, mark.dedupeKey, mark.suppressed ? 1 : 0, this.nowIso());
    return Number(res.changes) > 0;
  }

  /**
   * Atomically persist newly evaluated notification marks alongside the watch cursor
   * so process crashes can never advance the cursor without recording marks (or vice versa).
   */
  commitBatchCursorAndMarks(
    cursor: { epoch: string; cursor: number } | undefined,
    marks: readonly DedupeMarkInput[],
  ): DedupeMarkInput[] {
    return this.transaction(() => {
      const inserted: DedupeMarkInput[] = [];
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO dedupe_marks(principal_id, category, dedupe_key, suppressed, created_at)
         VALUES(?, ?, ?, ?, ?)`,
      );
      const now = this.nowIso();
      for (const mark of marks) {
        const res = stmt.run(
          mark.principalId,
          mark.category,
          mark.dedupeKey,
          mark.suppressed ? 1 : 0,
          now,
        );
        if (Number(res.changes) > 0) inserted.push(mark);
      }
      if (cursor) {
        this.setWatchCursor(cursor.epoch, cursor.cursor);
      }
      return inserted;
    });
  }

  getPreferences(principalId: string): NotifyPreferences {
    const row = this.db
      .prepare('SELECT prefs_json FROM user_preferences WHERE principal_id=?')
      .get(principalId) as { prefs_json?: string } | undefined;
    if (!row?.prefs_json) return defaultNotifyPreferences(this.defaultThresholdMs);
    try {
      const parsed = JSON.parse(row.prefs_json) as NotifyPreferencesPatch;
      return mergeNotifyPreferences(defaultNotifyPreferences(this.defaultThresholdMs), parsed);
    } catch {
      return defaultNotifyPreferences(this.defaultThresholdMs);
    }
  }

  touchSubject(subject: PluginSubject): void {
    const normalized = normalizeBackgroundSubject(subject);
    const ownerKey = notifyPrincipalKey(normalized);
    const existing = this.getPreferences(ownerKey);
    const now = this.nowIso();
    const subjectJson = JSON.stringify(normalized);
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO user_preferences(principal_id, subject_json, prefs_json, updated_at)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET
             subject_json=excluded.subject_json,
             updated_at=excluded.updated_at`,
        )
        .run(ownerKey, subjectJson, JSON.stringify(existing), now);
      this.db
        .prepare(`UPDATE feishu_bindings SET subject_json=?, updated_at=? WHERE principal_id=?`)
        .run(subjectJson, now, ownerKey);
    });
  }

  upsertPreferences(
    _principalId: string,
    subject: PluginSubject,
    patch?: NotifyPreferencesPatch,
  ): NotifyPreferences {
    const normalized = normalizeBackgroundSubject(subject);
    const ownerKey = notifyPrincipalKey(normalized);
    const current = this.getPreferences(ownerKey);
    const next = patch ? mergeNotifyPreferences(current, patch) : current;
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO user_preferences(principal_id, subject_json, prefs_json, updated_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET
           subject_json=excluded.subject_json,
           prefs_json=excluded.prefs_json,
           updated_at=excluded.updated_at`,
      )
      .run(ownerKey, JSON.stringify(normalized), JSON.stringify(next), now);
    return next;
  }

  listPrincipals(): Array<{
    principalId: string;
    subject: PluginSubject;
    preferences: NotifyPreferences;
  }> {
    const rows = this.db
      .prepare('SELECT principal_id, subject_json, prefs_json FROM user_preferences')
      .all() as Array<{ principal_id: string; subject_json: string; prefs_json: string }>;
    const out: Array<{
      principalId: string;
      subject: PluginSubject;
      preferences: NotifyPreferences;
    }> = [];
    for (const row of rows) {
      try {
        const subject = normalizeBackgroundSubject(JSON.parse(row.subject_json) as PluginSubject);
        const prefs = mergeNotifyPreferences(
          defaultNotifyPreferences(this.defaultThresholdMs),
          JSON.parse(row.prefs_json) as NotifyPreferencesPatch,
        );
        out.push({ principalId: row.principal_id, subject, preferences: prefs });
      } catch {
        /* ignore malformed row */
      }
    }
    return out;
  }

  getPrincipalSubject(principalId: string): PluginSubject | undefined {
    const row = this.db
      .prepare('SELECT subject_json FROM user_preferences WHERE principal_id=?')
      .get(principalId) as { subject_json?: string } | undefined;
    if (!row?.subject_json) return undefined;
    try {
      return normalizeBackgroundSubject(JSON.parse(row.subject_json) as PluginSubject);
    } catch {
      return undefined;
    }
  }

  private toPublicSub(row: Record<string, unknown>): WebPushSubscriptionPublic {
    const endpoint = String(row.endpoint);
    const host = String(row.endpoint_host);
    return {
      id: String(row.id),
      endpointHost: host,
      endpointPreview: previewEndpoint(endpoint, host),
      endpointFingerprint: String(row.endpoint_hash),
      ...(typeof row.user_agent === 'string' && row.user_agent && { userAgent: row.user_agent }),
      active: Number(row.active) === 1,
      ...(typeof row.last_error === 'string' && row.last_error && { lastError: row.last_error }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertWebPushSubscription(
    principalId: string,
    input: {
      endpoint: string;
      endpointHost: string;
      p256dh: string;
      auth: string;
      userAgent?: string;
    },
  ): WebPushSubscriptionPublic {
    const endpointHash = hashEndpoint(input.endpoint);
    const now = this.nowIso();
    return this.transaction(() => {
      // Atomically deactivate any other principal's binding sharing this browser endpoint
      // so switching accounts in the same browser never leaks cross-tenant push notifications.
      this.db
        .prepare(
          `UPDATE web_push_subscriptions
           SET active=0, last_error=?, updated_at=?
           WHERE endpoint_hash=? AND principal_id<>? AND active=1`,
        )
        .run('该浏览器推送端点已切换到其他账号', now, endpointHash, principalId);

      const existing = this.db
        .prepare('SELECT id FROM web_push_subscriptions WHERE principal_id=? AND endpoint_hash=?')
        .get(principalId, endpointHash) as { id?: string } | undefined;
      const id = existing?.id ?? randomUUID();
      if (existing?.id) {
        this.db
          .prepare(
            `UPDATE web_push_subscriptions
             SET endpoint=?, endpoint_host=?, p256dh=?, auth=?, user_agent=?, active=1, last_error=NULL, updated_at=?
             WHERE id=?`,
          )
          .run(
            input.endpoint,
            input.endpointHost,
            input.p256dh,
            input.auth,
            input.userAgent ?? null,
            now,
            id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO web_push_subscriptions(
               id, principal_id, endpoint, endpoint_hash, endpoint_host, p256dh, auth, user_agent, active, last_error, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
          )
          .run(
            id,
            principalId,
            input.endpoint,
            endpointHash,
            input.endpointHost,
            input.p256dh,
            input.auth,
            input.userAgent ?? null,
            now,
            now,
          );
      }
      const row = this.db
        .prepare('SELECT * FROM web_push_subscriptions WHERE id=?')
        .get(id) as Record<string, unknown>;
      return this.toPublicSub(row);
    });
  }

  listWebPushSubscriptionsPublic(principalId: string): WebPushSubscriptionPublic[] {
    const rows = this.db
      .prepare('SELECT * FROM web_push_subscriptions WHERE principal_id=? ORDER BY updated_at DESC')
      .all(principalId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toPublicSub(row));
  }

  listActiveWebPushSubscriptionsInternal(principalId: string): StoredWebPushSubscription[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM web_push_subscriptions WHERE principal_id=? AND active=1 ORDER BY updated_at DESC',
      )
      .all(principalId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      principalId: String(row.principal_id),
      endpoint: String(row.endpoint),
      endpointHash: String(row.endpoint_hash),
      endpointHost: String(row.endpoint_host),
      p256dh: String(row.p256dh),
      auth: String(row.auth),
      ...(typeof row.user_agent === 'string' && row.user_agent && { userAgent: row.user_agent }),
      active: Number(row.active) === 1,
      ...(typeof row.last_error === 'string' && row.last_error && { lastError: row.last_error }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  deleteWebPushSubscription(principalId: string, idOrFingerprint: string): boolean {
    const res = this.db
      .prepare(
        'DELETE FROM web_push_subscriptions WHERE principal_id=? AND (id=? OR endpoint_hash=?)',
      )
      .run(principalId, idOrFingerprint, idOrFingerprint);
    return Number(res.changes) > 0;
  }

  deactivateWebPushSubscription(id: string, lastError: string): void {
    this.db
      .prepare('UPDATE web_push_subscriptions SET active=0, last_error=?, updated_at=? WHERE id=?')
      .run(lastError.slice(0, 500), this.nowIso(), id);
  }

  recordWebPushError(id: string, lastError: string | null): void {
    this.db
      .prepare('UPDATE web_push_subscriptions SET last_error=?, updated_at=? WHERE id=?')
      .run(lastError ? lastError.slice(0, 500) : null, this.nowIso(), id);
  }

  countWebPushSubscriptions(principalId: string): { active: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active
         FROM web_push_subscriptions WHERE principal_id=?`,
      )
      .get(principalId) as { total?: number; active?: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  createFeishuPairCode(
    _principalId: string,
    subject: PluginSubject,
    ttlMs = DEFAULT_PAIR_CODE_TTL_MS,
  ): { code: string; expiresAt: string } {
    const normalized = normalizeBackgroundSubject(subject);
    const ownerKey = notifyPrincipalKey(normalized);
    const code = generatePairCode();
    const nowMs = this.now();
    const expiresAtMs = nowMs + ttlMs;
    const nowIso = new Date(nowMs).toISOString();
    this.transaction(() => {
      // Expire old unused codes for this principal to avoid clutter.
      this.db
        .prepare('DELETE FROM feishu_pair_codes WHERE principal_id=? AND used_at IS NULL')
        .run(ownerKey);
      this.db
        .prepare(
          `INSERT INTO feishu_pair_codes(code, principal_id, subject_json, expires_at, used_at, created_at)
           VALUES(?, ?, ?, ?, NULL, ?)`,
        )
        .run(code, ownerKey, JSON.stringify(normalized), expiresAtMs, nowIso);
    });
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  redeemFeishuPairCode(
    rawCode: string,
    identity: { appId: string; tenantKey: string; openId: string },
  ):
    | { ok: true; principalId: string; subject: PluginSubject }
    | { ok: false; reason: 'invalid' | 'expired' | 'used' } {
    const code = rawCode.trim().toUpperCase();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM feishu_pair_codes WHERE code=?').get(code) as
        | {
            code: string;
            principal_id: string;
            subject_json: string;
            expires_at: number;
            used_at: string | null;
          }
        | undefined;
      if (!row) return { ok: false, reason: 'invalid' };
      if (row.used_at) return { ok: false, reason: 'used' };
      if (Number(row.expires_at) <= nowMs) return { ok: false, reason: 'expired' };
      const subject = normalizeBackgroundSubject(JSON.parse(row.subject_json) as PluginSubject);
      const ownerKey = notifyPrincipalKey(subject);
      const subjectJson = JSON.stringify(subject);
      const marked = this.db
        .prepare('UPDATE feishu_pair_codes SET used_at=? WHERE code=? AND used_at IS NULL')
        .run(nowIso, code);
      if (Number(marked.changes) !== 1) return { ok: false, reason: 'used' };
      // If this Feishu user was previously bound to another principal, remove that stale mapping first.
      this.db
        .prepare(
          'DELETE FROM feishu_bindings WHERE app_id=? AND tenant_key=? AND open_id=? AND principal_id<>?',
        )
        .run(identity.appId, identity.tenantKey, identity.openId, ownerKey);
      const existing = this.db
        .prepare('SELECT default_target_json FROM feishu_bindings WHERE principal_id=?')
        .get(ownerKey) as { default_target_json?: string | null } | undefined;
      this.db
        .prepare(
          `INSERT INTO feishu_bindings(
             principal_id, app_id, tenant_key, open_id, subject_json, default_target_json, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET
             app_id=excluded.app_id,
             tenant_key=excluded.tenant_key,
             open_id=excluded.open_id,
             subject_json=excluded.subject_json,
             updated_at=excluded.updated_at`,
        )
        .run(
          ownerKey,
          identity.appId,
          identity.tenantKey,
          identity.openId,
          subjectJson,
          existing?.default_target_json ?? null,
          nowIso,
          nowIso,
        );
      this.touchSubject(subject);
      return { ok: true, principalId: ownerKey, subject };
    });
  }

  private parseBindingRow(row: Record<string, unknown>): StoredFeishuBinding {
    return {
      principalId: String(row.principal_id),
      appId: String(row.app_id),
      tenantKey: String(row.tenant_key),
      openId: String(row.open_id),
      subject: normalizeBackgroundSubject(JSON.parse(String(row.subject_json)) as PluginSubject),
      ...(typeof row.default_target_json === 'string' && row.default_target_json
        ? { defaultTarget: JSON.parse(row.default_target_json) as FeishuDispatchTarget }
        : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getFeishuBinding(principalId: string): StoredFeishuBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM feishu_bindings WHERE principal_id=?')
      .get(principalId) as Record<string, unknown> | undefined;
    return row ? this.parseBindingRow(row) : undefined;
  }

  getFeishuBindingByIdentity(
    appId: string,
    tenantKey: string,
    openId: string,
  ): StoredFeishuBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM feishu_bindings WHERE app_id=? AND tenant_key=? AND open_id=?')
      .get(appId, tenantKey, openId) as Record<string, unknown> | undefined;
    return row ? this.parseBindingRow(row) : undefined;
  }

  getFeishuBindingPublic(principalId: string, activeAppId?: string): FeishuBindingPublic {
    const binding = this.getFeishuBinding(principalId);
    if (!binding) return { bound: false };
    if (activeAppId && binding.appId !== activeAppId) {
      return {
        bound: false,
        rebindRequired: true,
        appId: binding.appId,
        ...(binding.defaultTarget && { defaultTarget: binding.defaultTarget }),
        updatedAt: binding.updatedAt,
      };
    }
    return {
      bound: true,
      appId: binding.appId,
      tenantKey: binding.tenantKey,
      openIdMasked: maskSecretIdentifier(binding.openId),
      ...(binding.defaultTarget && { defaultTarget: binding.defaultTarget }),
      updatedAt: binding.updatedAt,
    };
  }

  updateFeishuDefaultTarget(
    principalId: string,
    target: FeishuDispatchTarget | null,
  ): FeishuBindingPublic {
    const binding = this.getFeishuBinding(principalId);
    if (!binding) {
      throw new PierError('feishu_not_bound', '请先通过飞书配对码完成账号绑定。', 404);
    }
    this.db
      .prepare(
        'UPDATE feishu_bindings SET default_target_json=?, updated_at=? WHERE principal_id=?',
      )
      .run(target ? JSON.stringify(target) : null, this.nowIso(), principalId);
    return this.getFeishuBindingPublic(principalId);
  }

  deleteFeishuBinding(principalId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM feishu_bindings WHERE principal_id=?')
      .run(principalId);
    return Number(res.changes) > 0;
  }

  recordFeishuThread(input: {
    messageId: string;
    rootId?: string;
    principalId: string;
    sessionId: string;
    category: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO feishu_threads(message_id, root_id, principal_id, session_id, category, created_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.rootId ?? input.messageId,
        input.principalId,
        input.sessionId,
        input.category,
        this.nowIso(),
      );
  }

  resolveFeishuThread(ids: { rootId?: string; parentId?: string }): StoredFeishuThread | undefined {
    const candidates = [ids.rootId, ids.parentId].filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    );
    for (const id of candidates) {
      const row = this.db
        .prepare('SELECT * FROM feishu_threads WHERE message_id=? OR root_id=? LIMIT 1')
        .get(id, id) as Record<string, unknown> | undefined;
      if (row) {
        return {
          messageId: String(row.message_id),
          ...(typeof row.root_id === 'string' && row.root_id ? { rootId: row.root_id } : {}),
          principalId: String(row.principal_id),
          sessionId: String(row.session_id),
          category: String(row.category),
          createdAt: String(row.created_at),
        };
      }
    }
    return undefined;
  }

  tryClaimInboundMessage(messageId: string): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO feishu_inbound_messages(message_id, created_at) VALUES(?, ?)')
      .run(messageId, this.nowIso());
    return Number(res.changes) > 0;
  }

  createFeishuAction(input: {
    principalId: string;
    appId: string;
    tenantKey: string;
    openId: string;
    kind: 'approval' | 'question' | 'escalation';
    sessionId: string;
    payload: Record<string, unknown>;
    ttlMs?: number;
  }): StoredFeishuAction {
    const actionId = randomBytes(16).toString('base64url');
    const nowMs = this.now();
    const expiresAt = nowMs + (input.ttlMs ?? DEFAULT_ACTION_TTL_MS);
    const nowIso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO feishu_actions(
           action_id, principal_id, app_id, tenant_key, open_id, kind, session_id,
           payload_json, status, expires_at, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        actionId,
        input.principalId,
        input.appId,
        input.tenantKey,
        input.openId,
        input.kind,
        input.sessionId,
        JSON.stringify(input.payload),
        expiresAt,
        nowIso,
        nowIso,
      );
    return this.getFeishuAction(actionId)!;
  }

  private parseActionRow(row: Record<string, unknown>): StoredFeishuAction {
    return {
      actionId: String(row.action_id),
      principalId: String(row.principal_id),
      appId: String(row.app_id),
      tenantKey: String(row.tenant_key),
      openId: String(row.open_id),
      kind: String(row.kind) as StoredFeishuAction['kind'],
      sessionId: String(row.session_id),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      status: String(row.status) as StoredFeishuAction['status'],
      ...(row.selected_index !== null && row.selected_index !== undefined
        ? { selectedIndex: Number(row.selected_index) }
        : {}),
      ...(typeof row.selected_value === 'string' ? { selectedValue: row.selected_value } : {}),
      ...(typeof row.request_id === 'string' ? { requestId: row.request_id } : {}),
      ...(typeof row.result_summary === 'string' ? { resultSummary: row.result_summary } : {}),
      expiresAt: Number(row.expires_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getFeishuAction(actionId: string): StoredFeishuAction | undefined {
    const row = this.db.prepare('SELECT * FROM feishu_actions WHERE action_id=?').get(actionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseActionRow(row) : undefined;
  }

  claimFeishuAction(
    actionId: string,
    claim: { requestId: string; selectedIndex?: number; selectedValue?: string },
  ):
    | { claimed: true; action: StoredFeishuAction }
    | {
        claimed: false;
        reason: 'not_found' | 'expired' | 'already_claimed';
        action?: StoredFeishuAction;
      } {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const existing = this.getFeishuAction(actionId);
      if (!existing) return { claimed: false, reason: 'not_found' };
      if (existing.status !== 'pending') {
        return { claimed: false, reason: 'already_claimed', action: existing };
      }
      if (existing.expiresAt <= nowMs) {
        this.db
          .prepare(`UPDATE feishu_actions SET status='expired', updated_at=? WHERE action_id=?`)
          .run(nowIso, actionId);
        return { claimed: false, reason: 'expired', action: this.getFeishuAction(actionId) };
      }
      const res = this.db
        .prepare(
          `UPDATE feishu_actions
           SET status='claimed', selected_index=?, selected_value=?, request_id=?, updated_at=?
           WHERE action_id=? AND status='pending' AND expires_at > ?`,
        )
        .run(
          claim.selectedIndex ?? null,
          claim.selectedValue ?? null,
          claim.requestId,
          nowIso,
          actionId,
          nowMs,
        );
      if (Number(res.changes) !== 1) {
        return {
          claimed: false,
          reason: 'already_claimed',
          action: this.getFeishuAction(actionId),
        };
      }
      return { claimed: true, action: this.getFeishuAction(actionId)! };
    });
  }

  settleFeishuAction(
    actionId: string,
    status: 'succeeded' | 'failed',
    resultSummary: string,
  ): void {
    this.db
      .prepare(
        'UPDATE feishu_actions SET status=?, result_summary=?, updated_at=? WHERE action_id=?',
      )
      .run(status, resultSummary.slice(0, 1000), this.nowIso(), actionId);
  }

  recordDelivery(input: {
    principalId: string;
    channel: string;
    category: NotifyCategory;
    dedupeKey: string;
    sessionId: string;
    status: 'sent' | 'failed';
    externalMessageId?: string;
    error?: string;
  }): void {
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO deliveries(
           id, principal_id, channel, category, dedupe_key, session_id, status, external_message_id, error, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(principal_id, channel, dedupe_key) DO UPDATE SET
           status=excluded.status,
           external_message_id=COALESCE(excluded.external_message_id, deliveries.external_message_id),
           error=excluded.error,
           updated_at=excluded.updated_at`,
      )
      .run(
        randomUUID(),
        input.principalId,
        input.channel,
        input.category,
        input.dedupeKey,
        input.sessionId,
        input.status,
        input.externalMessageId ?? null,
        input.error ? input.error.slice(0, 500) : null,
        now,
        now,
      );
  }

  deliveryStats(principalId: string): { sent: number; failed: number; suppressed: number } {
    const delRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
         FROM deliveries WHERE principal_id=?`,
      )
      .get(principalId) as { sent?: number | null; failed?: number | null } | undefined;
    const supRow = this.db
      .prepare(
        'SELECT COUNT(*) AS suppressed FROM dedupe_marks WHERE principal_id=? AND suppressed=1',
      )
      .get(principalId) as { suppressed?: number } | undefined;
    return {
      sent: Number(delRow?.sent ?? 0),
      failed: Number(delRow?.failed ?? 0),
      suppressed: Number(supRow?.suppressed ?? 0),
    };
  }
}
