import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PluginSubject } from '@ai-pier/core/plugin';
import {
  defaultNotifyPreferences,
  mergeNotifyPreferences,
  normalizeBackgroundSubject,
  notifyPrincipalKey,
  type NotifyCategory,
  type NotifyPreferences,
  type NotifyPreferencesPatch,
} from './model.ts';

export const notifyDatabase = 'notify.sqlite';

export interface DedupeMarkInput {
  principalId: string;
  category: NotifyCategory;
  dedupeKey: string;
  suppressed: boolean;
}

function parsePreferences(json: string): NotifyPreferences {
  const patch = JSON.parse(json) as NotifyPreferencesPatch & {
    categories?: { long_turn?: boolean };
  };
  const { categories } = patch;
  if (typeof categories?.long_turn === 'boolean' && categories.turn_terminal === undefined) {
    categories.turn_terminal = categories.long_turn;
  }
  return mergeNotifyPreferences(defaultNotifyPreferences(), patch);
}

export abstract class NotifyDatabase {
  readonly dir: string;
  protected readonly db: DatabaseSync;
  protected readonly now: () => number;
  private inTransaction = false;
  private closed = false;

  constructor(stateDir: string, options: { now?: () => number } = {}) {
    this.dir = join(stateDir, 'plugins', 'notify');
    this.now = options.now ?? (() => Date.now());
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
        thread_id TEXT,
        principal_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        category TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feishu_threads_root ON feishu_threads(root_id);

      CREATE TABLE IF NOT EXISTS feishu_session_anchors (
        principal_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL DEFAULT '',
        open_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL,
        root_message_id TEXT NOT NULL,
        thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_id, app_id, session_id)
      );

      CREATE TABLE IF NOT EXISTS feishu_session_snapshots (
        principal_id TEXT PRIMARY KEY,
        items_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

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
    const threadColumns = this.db.prepare('PRAGMA table_info(feishu_threads)').all();
    if (!threadColumns.some((column) => column.name === 'thread_id')) {
      this.db.exec('ALTER TABLE feishu_threads ADD COLUMN thread_id TEXT');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_feishu_threads_thread ON feishu_threads(thread_id)',
    );
    const anchorColumns = this.db.prepare('PRAGMA table_info(feishu_session_anchors)').all();
    if (!anchorColumns.some((column) => column.name === 'tenant_key')) {
      this.db.exec(
        "ALTER TABLE feishu_session_anchors ADD COLUMN tenant_key TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!anchorColumns.some((column) => column.name === 'open_id')) {
      this.db.exec(
        "ALTER TABLE feishu_session_anchors ADD COLUMN open_id TEXT NOT NULL DEFAULT ''",
      );
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_feishu_actions_pending_disambiguate
       ON feishu_actions(expires_at)
       WHERE kind='session_disambiguate' AND status='pending'`,
    );
  }

  protected nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  protected transaction<T>(fn: () => T): T {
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
    if (!row?.prefs_json) return defaultNotifyPreferences();
    try {
      return parsePreferences(row.prefs_json);
    } catch {
      return defaultNotifyPreferences();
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
        const prefs = parsePreferences(row.prefs_json);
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
