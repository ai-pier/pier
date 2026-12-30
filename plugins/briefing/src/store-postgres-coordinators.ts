import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  createDefaultDigestState,
  type BriefingAuditRecord,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingMemoryEntry,
  type BriefingOwnerPrefs,
} from './model.ts';
import {
  buildPostgresV1ToV2MigrationStatements,
  buildPostgresV2Statements,
  buildPostgresV2ToV3MigrationStatements,
} from './store-migrations.ts';
import {
  buildPostgresV3ToV4MigrationStatements,
  type PostgresBriefingV4Tables,
} from './store-migrations-v4.ts';
import {
  buildPostgresV4ToV5MigrationStatements,
  buildPostgresV5ToV6MigrationStatements,
  buildPostgresV6ToV7MigrationStatements,
  buildPostgresV7ToV8MigrationStatements,
} from './store-migrations-v5.ts';
import {
  memoryCreateCandidateKey,
  rowToAudit,
  rowToCoordinator,
  rowToDigestState,
  rowToMemory,
  rowToOwnerPrefs,
  type BriefingAuditRow,
  type BriefingCoordinatorRow,
  type BriefingDigestRow,
  type BriefingMemoryRow,
  type BriefingOwnerPrefsRow,
  type RecordAuditInput,
  type UpsertMemoryInput,
} from './store-schema.ts';

export async function runPostgresBriefingMigrations(
  tx: PluginSqlExecutor,
  migrationsTable: string,
  tables: PostgresBriefingV4Tables,
): Promise<void> {
  const applied = await tx.query<{ version: number | string }>(
    `SELECT version FROM ${migrationsTable} WHERE plugin_id = 'briefing' ORDER BY version ASC`,
  );
  const versions = new Set(applied.rows.map((r) => Number(r.version)));

  if (!versions.has(1) && !versions.has(2)) {
    for (const stmt of buildPostgresV2Statements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 1, '001_briefing_initial'), ('briefing', 2, '002_briefing_multi_coordinator')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
    versions.add(1);
    versions.add(2);
  } else if (versions.has(1) && !versions.has(2)) {
    for (const stmt of buildPostgresV1ToV2MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 2, '002_briefing_multi_coordinator')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
    versions.add(2);
  }

  if (!versions.has(3)) {
    for (const stmt of buildPostgresV2ToV3MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 3, '003_briefing_overview_enabled')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
    versions.add(3);
  }

  if (!versions.has(4)) {
    for (const stmt of buildPostgresV3ToV4MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 4, '004_briefing_coordinator_inbox_v2')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
    versions.add(4);
  }

  if (!versions.has(5)) {
    for (const stmt of buildPostgresV4ToV5MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 5, '005_briefing_triage_queue_seq_idempotency')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  }

  if (!versions.has(6)) {
    for (const stmt of buildPostgresV5ToV6MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 6, '006_briefing_active_since_event_cursor')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  }

  if (!versions.has(7)) {
    for (const stmt of buildPostgresV6ToV7MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 7, '007_briefing_session_watermarks')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  }

  if (!versions.has(8)) {
    for (const stmt of buildPostgresV7ToV8MigrationStatements(tables)) {
      await tx.query(stmt);
    }
    await tx.query(
      `INSERT INTO ${migrationsTable} (plugin_id, version, name)
       VALUES ('briefing', 8, '008_briefing_triage_queue_cleanup_index')
       ON CONFLICT (plugin_id, version) DO NOTHING`,
    );
  }
}

export class PostgresBriefingCoordinatorRepo {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly t: PostgresBriefingV4Tables;

  constructor(db: PluginPostgresDatabaseContext, tables: PostgresBriefingV4Tables) {
    this.db = db;
    this.t = tables;
  }

  async getOwnerPrefs(ownerId: string): Promise<BriefingOwnerPrefs> {
    const res = await this.db.query<BriefingOwnerPrefsRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.ownerPrefs} WHERE owner_id = $1`,
      [ownerId],
    );
    return res.rows[0]
      ? rowToOwnerPrefs(res.rows[0])
      : { ownerId, overviewEnabled: false, updatedAt: new Date().toISOString() };
  }

  async saveOwnerPrefs(prefs: BriefingOwnerPrefs): Promise<BriefingOwnerPrefs> {
    await this.db.query(
      `INSERT INTO ${this.t.ownerPrefs} (owner_id, overview_enabled, hint_dismissed_at, default_coordinator_id, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_id) DO UPDATE SET
         overview_enabled = EXCLUDED.overview_enabled,
         hint_dismissed_at = EXCLUDED.hint_dismissed_at,
         default_coordinator_id = EXCLUDED.default_coordinator_id,
         updated_at = EXCLUDED.updated_at`,
      [
        prefs.ownerId,
        prefs.overviewEnabled,
        prefs.hintDismissedAt ?? null,
        prefs.defaultCoordinatorId ?? null,
        prefs.updatedAt,
      ],
    );
    return this.getOwnerPrefs(prefs.ownerId);
  }

  async listKnownOwners(): Promise<string[]> {
    const res = await this.db.query<{ owner_id: string }>(
      `SELECT owner_id FROM ${this.t.ownerPrefs}
       UNION
       SELECT owner_id FROM ${this.t.coordinators}
       UNION
       SELECT owner_id FROM ${this.t.items}
       ORDER BY owner_id ASC`,
    );
    return res.rows.map((r) => r.owner_id);
  }

  async listCoordinators(ownerId: string): Promise<BriefingCoordinator[]> {
    const res = await this.db.query<BriefingCoordinatorRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.coordinators} WHERE owner_id = $1 ORDER BY created_at ASC, id ASC`,
      [ownerId],
    );
    return res.rows.map(rowToCoordinator);
  }

  async listAllCoordinators(): Promise<BriefingCoordinator[]> {
    const res = await this.db.query<BriefingCoordinatorRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.coordinators} ORDER BY owner_id ASC, created_at ASC, id ASC`,
    );
    return res.rows.map(rowToCoordinator);
  }

  async getCoordinator(ownerId: string, id: string): Promise<BriefingCoordinator | undefined> {
    const res = await this.db.query<BriefingCoordinatorRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.coordinators} WHERE owner_id = $1 AND id = $2`,
      [ownerId, id],
    );
    return res.rows[0] ? rowToCoordinator(res.rows[0]) : undefined;
  }

  async findCoordinatorsBySessionId(sessionId: string): Promise<BriefingCoordinator[]> {
    const res = await this.db.query<BriefingCoordinatorRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.coordinators} WHERE coordinator_session_id = $1 ORDER BY created_at ASC`,
      [sessionId],
    );
    return res.rows.map(rowToCoordinator);
  }

  async saveCoordinator(coord: BriefingCoordinator): Promise<BriefingCoordinator> {
    await this.db.query(
      `INSERT INTO ${this.t.coordinators} (
        id, owner_id, name, enabled, scope_json, coordinator_session_id,
        deterministic_only, default_prompt, debounce_seconds,
        max_wait_seconds, max_batch_size, allow_auto_reply,
        morning_enabled, morning_time, evening_enabled, evening_time,
        custom_cron, timezone, notify_digest_enabled,
        last_digest_at, last_digest_status, last_digest_error, last_digest_error_code,
        consecutive_failures, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        enabled = EXCLUDED.enabled,
        scope_json = EXCLUDED.scope_json,
        coordinator_session_id = EXCLUDED.coordinator_session_id,
        deterministic_only = EXCLUDED.deterministic_only,
        default_prompt = EXCLUDED.default_prompt,
        debounce_seconds = EXCLUDED.debounce_seconds,
        max_wait_seconds = EXCLUDED.max_wait_seconds,
        max_batch_size = EXCLUDED.max_batch_size,
        allow_auto_reply = EXCLUDED.allow_auto_reply,
        morning_enabled = EXCLUDED.morning_enabled,
        morning_time = EXCLUDED.morning_time,
        evening_enabled = EXCLUDED.evening_enabled,
        evening_time = EXCLUDED.evening_time,
        custom_cron = EXCLUDED.custom_cron,
        timezone = EXCLUDED.timezone,
        notify_digest_enabled = EXCLUDED.notify_digest_enabled,
        last_digest_at = EXCLUDED.last_digest_at,
        last_digest_status = EXCLUDED.last_digest_status,
        last_digest_error = EXCLUDED.last_digest_error,
        last_digest_error_code = EXCLUDED.last_digest_error_code,
        consecutive_failures = EXCLUDED.consecutive_failures,
        updated_at = EXCLUDED.updated_at`,
      [
        coord.id,
        coord.ownerId,
        coord.name,
        coord.enabled,
        JSON.stringify(coord.scope),
        coord.coordinatorSessionId ?? null,
        coord.deterministicOnly,
        coord.defaultPrompt,
        coord.debounceSeconds,
        coord.maxWaitSeconds,
        coord.maxBatchSize,
        coord.allowAutoReply,
        coord.morningEnabled,
        coord.morningTime,
        coord.eveningEnabled,
        coord.eveningTime,
        coord.customCron ?? null,
        coord.timezone,
        coord.notifyDigestEnabled,
        coord.lastDigestAt ?? null,
        coord.lastDigestStatus,
        coord.lastDigestError ?? null,
        coord.lastDigestErrorCode ?? null,
        coord.consecutiveFailures,
        coord.createdAt,
        coord.updatedAt,
      ],
    );
    return (await this.getCoordinator(coord.ownerId, coord.id))!;
  }

  async deleteCoordinator(ownerId: string, id: string): Promise<boolean> {
    const nowIso = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const check = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.t.coordinators} WHERE owner_id = $1 AND id = $2`,
        [ownerId, id],
      );
      if (check.rows.length === 0) return false;
      await tx.query(
        `UPDATE ${this.t.triageQueue}
            SET status = 'failed', last_error = 'coordinator_not_found', updated_at = $1
          WHERE owner_id = $2 AND coordinator_id = $3 AND status IN ('queued', 'processing')`,
        [nowIso, ownerId, id],
      );
      await tx.query(
        `UPDATE ${this.t.items}
            SET triage_status = 'failed', triage_error = 'coordinator_not_found', updated_at = $1
          WHERE owner_id = $2 AND coordinator_id = $3 AND source = 'lead_inbox'
            AND status = 'open' AND triage_status IN ('pending', 'queued', 'triaging')`,
        [nowIso, ownerId, id],
      );
      await tx.query(
        `DELETE FROM ${this.t.items}
          WHERE owner_id = $1 AND coordinator_id = $2 AND source != 'lead_inbox'`,
        [ownerId, id],
      );
      await tx.query(
        `DELETE FROM ${this.t.watermarks} WHERE owner_id = $1 AND coordinator_id = $2`,
        [ownerId, id],
      );
      await tx.query(`DELETE FROM ${this.t.buffer} WHERE owner_id = $1 AND coordinator_id = $2`, [
        ownerId,
        id,
      ]);
      await tx.query(`DELETE FROM ${this.t.memories} WHERE owner_id = $1 AND coordinator_id = $2`, [
        ownerId,
        id,
      ]);
      await tx.query(`DELETE FROM ${this.t.audits} WHERE owner_id = $1 AND coordinator_id = $2`, [
        ownerId,
        id,
      ]);
      await tx.query(`DELETE FROM ${this.t.digests} WHERE owner_id = $1 AND coordinator_id = $2`, [
        ownerId,
        id,
      ]);
      await tx.query(`DELETE FROM ${this.t.coordinators} WHERE owner_id = $1 AND id = $2`, [
        ownerId,
        id,
      ]);
      await tx.query(
        `UPDATE ${this.t.ownerPrefs}
            SET default_coordinator_id = NULL, updated_at = $1
          WHERE owner_id = $2 AND default_coordinator_id = $3`,
        [new Date().toISOString(), ownerId, id],
      );
      return true;
    });
  }

  async getDigestState(ownerId: string, coordinatorId: string): Promise<BriefingDigestState> {
    const res = await this.db.query<BriefingDigestRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.digests} WHERE owner_id = $1 AND coordinator_id = $2`,
      [ownerId, coordinatorId],
    );
    return res.rows[0]
      ? rowToDigestState(res.rows[0])
      : createDefaultDigestState(ownerId, new Date().toISOString(), coordinatorId);
  }

  async saveDigestState(
    coordinatorId: string,
    state: BriefingDigestState,
  ): Promise<BriefingDigestState> {
    await this.db.query(
      `INSERT INTO ${this.t.digests} (
        coordinator_id, owner_id, status, last_run_at, last_success_at, last_trigger,
        last_error, last_error_code, consecutive_failures, pending_buffer_count,
        next_scheduled_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (coordinator_id) DO UPDATE SET
        status = EXCLUDED.status,
        last_run_at = EXCLUDED.last_run_at,
        last_success_at = EXCLUDED.last_success_at,
        last_trigger = EXCLUDED.last_trigger,
        last_error = EXCLUDED.last_error,
        last_error_code = EXCLUDED.last_error_code,
        consecutive_failures = EXCLUDED.consecutive_failures,
        pending_buffer_count = EXCLUDED.pending_buffer_count,
        next_scheduled_at = EXCLUDED.next_scheduled_at,
        updated_at = EXCLUDED.updated_at`,
      [
        coordinatorId,
        state.ownerId,
        state.status,
        state.lastRunAt ?? null,
        state.lastSuccessAt ?? null,
        state.lastTrigger ?? null,
        state.lastError ?? null,
        state.lastErrorCode ?? null,
        state.consecutiveFailures,
        state.pendingBufferCount,
        state.nextScheduledAt ?? null,
        state.updatedAt,
      ],
    );
    await this.db.query(
      `UPDATE ${this.t.coordinators} SET
        last_digest_at = $1,
        last_digest_status = $2,
        last_digest_error = $3,
        last_digest_error_code = $4,
        consecutive_failures = $5,
        updated_at = $6
      WHERE owner_id = $7 AND id = $8`,
      [
        state.lastRunAt ?? null,
        state.status,
        state.lastError ?? null,
        state.lastErrorCode ?? null,
        state.consecutiveFailures,
        state.updatedAt,
        state.ownerId,
        coordinatorId,
      ],
    );
    return this.getDigestState(state.ownerId, coordinatorId);
  }

  async listMemories(ownerId: string, coordinatorId: string): Promise<BriefingMemoryEntry[]> {
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.memories} WHERE owner_id = $1 AND coordinator_id = $2 ORDER BY updated_at DESC, key ASC`,
      [ownerId, coordinatorId],
    );
    return res.rows.map(rowToMemory);
  }

  async upsertMemory(input: UpsertMemoryInput): Promise<BriefingMemoryEntry> {
    const now = new Date().toISOString();
    if (input.createOnly) {
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const candidateKey = memoryCreateCandidateKey(input.key, attempt);
        const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
          `INSERT INTO ${this.t.memories} (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
           ON CONFLICT (owner_id, coordinator_id, key) DO NOTHING RETURNING *`,
          [
            randomUUID(),
            input.ownerId,
            input.coordinatorId,
            candidateKey,
            input.title,
            input.content,
            input.updatedBy,
            now,
          ],
        );
        if (res.rows[0]) return rowToMemory(res.rows[0]);
      }
      throw new PierError('conflict', 'Unable to allocate a unique memory key.', 409);
    }
    const res = await this.db.query<BriefingMemoryRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.memories} (id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
       ON CONFLICT (owner_id, coordinator_id, key) DO UPDATE SET
         title = EXCLUDED.title, content = EXCLUDED.content, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
        input.coordinatorId,
        input.key,
        input.title,
        input.content,
        input.updatedBy,
        now,
      ],
    );
    return rowToMemory(res.rows[0]!);
  }

  async deleteMemory(ownerId: string, coordinatorId: string, key: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.t.memories} WHERE owner_id = $1 AND coordinator_id = $2 AND key = $3`,
      [ownerId, coordinatorId, key],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordAudit(input: RecordAuditInput): Promise<BriefingAuditRecord> {
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `INSERT INTO ${this.t.audits} (id, owner_id, coordinator_id, session_id, session_title, action, summary, request_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        randomUUID(),
        input.ownerId,
        input.coordinatorId,
        input.sessionId ?? null,
        input.sessionTitle ?? null,
        input.action,
        input.summary,
        input.requestId ?? null,
        new Date().toISOString(),
      ],
    );
    return rowToAudit(res.rows[0]!);
  }

  async listAudits(
    ownerId: string,
    coordinatorId: string,
    limit = 50,
  ): Promise<BriefingAuditRecord[]> {
    const res = await this.db.query<BriefingAuditRow & Record<string, unknown>>(
      `SELECT * FROM ${this.t.audits} WHERE owner_id = $1 AND coordinator_id = $2 ORDER BY created_at DESC LIMIT $3`,
      [ownerId, coordinatorId, Math.max(1, Math.min(200, limit))],
    );
    return res.rows.map(rowToAudit);
  }
}
