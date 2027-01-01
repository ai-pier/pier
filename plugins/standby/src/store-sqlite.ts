import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import {
  DEFAULT_MAX_STANDBY_EVENTS,
  type StandbyDuty,
  type StandbyEventRecord,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
} from './model.ts';
import {
  ACTIVE_DUTY_STATUS_SQL,
  collectDutyPatchColumns,
  DUTY_MIGRATION_COLUMNS,
  hydratePolicyRow,
  mapDutyRow,
  mapEventRow,
  mapUniqueConstraintError,
  mergeStandbyPolicy,
  resolveStandbyDataDir,
  standbyDatabaseFile,
  type DutyRow,
  type EventRow,
  type PolicyRow,
} from './store-helpers.ts';
import type {
  ClaimDutySwitchPatch,
  ListDutiesFilter,
  StandaloneRedirectWrite,
  StandbyStoreLike,
  UpdateDutyExpected,
  UpdateDutyPatch,
} from './store-types.ts';

export { resolveStandbyDataDir, standbyDatabaseFile };

export class SqliteStandbyStore implements StandbyStoreLike {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir: string) {
    const dir = resolveStandbyDataDir(stateDir);
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(standbyDatabaseFile(stateDir));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS standby_policies (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS standby_duties (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL DEFAULT 0,
        matter_id TEXT,
        target_kind TEXT NOT NULL,
        origin_session_id TEXT NOT NULL,
        standby_session_id TEXT NOT NULL,
        origin_channel_key TEXT NOT NULL,
        origin_label TEXT NOT NULL,
        standby_channel_key TEXT NOT NULL,
        standby_label TEXT NOT NULL,
        origin_agent TEXT NOT NULL,
        origin_provider TEXT NOT NULL,
        origin_model TEXT,
        origin_effort TEXT,
        standby_agent TEXT NOT NULL,
        standby_provider TEXT NOT NULL,
        standby_model TEXT,
        standby_effort TEXT,
        trust_domain TEXT,
        status TEXT NOT NULL,
        switched_at TEXT NOT NULL,
        recovered_at TEXT,
        returned_at TEXT,
        last_reason TEXT,
        dismissed_return_at TEXT,
        pending_request_id TEXT,
        pending_action TEXT,
        pending_from_session_id TEXT,
        pending_target_channel_key TEXT,
        pending_target_label TEXT,
        pending_target_agent TEXT,
        pending_target_provider TEXT,
        pending_target_model TEXT,
        pending_target_effort TEXT,
        pending_reason TEXT,
        pending_previous_status TEXT,
        next_recovery_check_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);

    const existingCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(standby_duties)').all() as unknown as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    for (const [col, type] of DUTY_MIGRATION_COLUMNS) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE standby_duties ADD COLUMN ${col} ${type};`);
      }
    }

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_standby_duties_status_updated
        ON standby_duties(status, updated_at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_origin_session
        ON standby_duties(origin_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_standby_session
        ON standby_duties(standby_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_matter
        ON standby_duties(matter_id, status);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_next_recovery
        ON standby_duties(next_recovery_check_at)
        WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_matter
        ON standby_duties(matter_id)
        WHERE matter_id IS NOT NULL AND status IN ${ACTIVE_DUTY_STATUS_SQL};
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_origin
        ON standby_duties(origin_session_id)
        WHERE status IN ${ACTIVE_DUTY_STATUS_SQL};
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_standby
        ON standby_duties(standby_session_id)
        WHERE standby_session_id <> '' AND status IN ${ACTIVE_DUTY_STATUS_SQL};

      CREATE TABLE IF NOT EXISTS standby_redirects (
        from_session_id TEXT PRIMARY KEY,
        to_session_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_standby_redirects_to
        ON standby_redirects(to_session_id);

      INSERT INTO standby_redirects (from_session_id, to_session_id, root_session_id, updated_at)
      SELECT origin_session_id, standby_session_id, origin_session_id, updated_at
      FROM standby_duties
      WHERE target_kind = 'session'
        AND status IN ('on_duty', 'origin_recovered')
        AND standby_session_id <> ''
        AND origin_session_id <> standby_session_id
      ON CONFLICT(from_session_id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS standby_events (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL,
        duty_id TEXT,
        session_id TEXT,
        matter_id TEXT,
        origin_channel_key TEXT,
        target_channel_key TEXT,
        reason TEXT,
        detail TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_standby_events_created
        ON standby_events(created_at DESC, seq DESC);
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  getPolicy(): StandbyPolicy {
    const row = this.db
      .prepare('SELECT id, policy_json, revision, updated_at FROM standby_policies WHERE id = 1')
      .get() as PolicyRow | undefined;
    return hydratePolicyRow(row);
  }

  updatePolicy(patch: StandbyPolicyPutInput, nowIso: string): StandbyPolicy {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT id, policy_json, revision, updated_at FROM standby_policies WHERE id = 1')
        .get() as PolicyRow | undefined;
      const current = hydratePolicyRow(row);
      if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
        throw new PierError('revision_conflict', '顶班配置已被其他操作更新，请刷新后重试。', 409);
      }
      const next = mergeStandbyPolicy(current, patch, nowIso);
      this.db
        .prepare(
          `INSERT INTO standby_policies (id, policy_json, revision, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             policy_json = excluded.policy_json,
             revision = excluded.revision,
             updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(next), next.revision, nowIso);
      this.db.exec('COMMIT');
      return next;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getDuty(id: string): StandbyDuty | undefined {
    const row = this.db.prepare('SELECT * FROM standby_duties WHERE id = ?').get(id) as
      | DutyRow
      | undefined;
    return row ? mapDutyRow(row) : undefined;
  }

  getActiveDutyBySession(sessionId: string): StandbyDuty | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM standby_duties
         WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
           AND (standby_session_id = ? OR origin_session_id = ?)
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(sessionId, sessionId) as DutyRow | undefined;
    return row ? mapDutyRow(row) : undefined;
  }

  getActiveDutyByMatter(matterId: string): StandbyDuty | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM standby_duties
         WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
           AND matter_id = ?
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(matterId) as DutyRow | undefined;
    return row ? mapDutyRow(row) : undefined;
  }

  listPendingRecoveryDuties(): StandbyDuty[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM standby_duties
         WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL
         ORDER BY next_recovery_check_at ASC, seq ASC`,
      )
      .all() as unknown as DutyRow[];
    return rows.map(mapDutyRow);
  }

  getLatestStandaloneRedirect(
    fromSessionId: string,
  ): { targetSessionId: string; reason: string } | undefined {
    const row = this.db
      .prepare('SELECT to_session_id FROM standby_redirects WHERE from_session_id = ?')
      .get(fromSessionId) as { to_session_id: string } | undefined;
    if (!row?.to_session_id || row.to_session_id === fromSessionId) return undefined;
    return {
      targetSessionId: row.to_session_id,
      reason: 'standby_session_handover',
    };
  }

  private writeStandaloneRedirectInTx(input: StandaloneRedirectWrite): void {
    if (!input.fromSessionId || !input.toSessionId || input.fromSessionId === input.toSessionId) {
      return;
    }
    this.db
      .prepare(
        `INSERT INTO standby_redirects (from_session_id, to_session_id, root_session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(from_session_id) DO UPDATE SET
           to_session_id = excluded.to_session_id,
           root_session_id = excluded.root_session_id,
           updated_at = excluded.updated_at`,
      )
      .run(input.fromSessionId, input.toSessionId, input.rootSessionId, input.updatedAt);
    this.db
      .prepare(
        `UPDATE standby_redirects
         SET to_session_id = ?, updated_at = ?
         WHERE to_session_id = ? AND from_session_id <> ?`,
      )
      .run(input.toSessionId, input.updatedAt, input.fromSessionId, input.toSessionId);
    this.db
      .prepare('DELETE FROM standby_redirects WHERE from_session_id = ?')
      .run(input.toSessionId);
  }

  upsertStandaloneRedirect(input: StandaloneRedirectWrite): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.writeStandaloneRedirectInTx(input);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listDuties(filter: ListDutiesFilter = {}): StandbyDuty[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter.sessionId) {
      clauses.push('(origin_session_id = ? OR standby_session_id = ?)');
      params.push(filter.sessionId, filter.sessionId);
    }
    if (filter.matterId) {
      clauses.push('matter_id = ?');
      params.push(filter.matterId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM standby_duties
         ${where}
         ORDER BY updated_at DESC, seq DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as DutyRow[];
    return rows.map(mapDutyRow);
  }

  createDuty(duty: StandbyDuty): StandbyDuty {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM standby_duties')
        .get() as { next_seq: number };
      this.db
        .prepare(
          `INSERT INTO standby_duties (
            id, seq, matter_id, target_kind, origin_session_id, standby_session_id,
            origin_channel_key, origin_label, standby_channel_key, standby_label,
            origin_agent, origin_provider, origin_model, origin_effort,
            standby_agent, standby_provider, standby_model, standby_effort,
            trust_domain, status, switched_at, recovered_at, returned_at,
            last_reason, dismissed_return_at,
            pending_request_id, pending_action, pending_from_session_id,
            pending_target_channel_key, pending_target_label, pending_target_agent,
            pending_target_provider, pending_target_model, pending_target_effort,
            pending_reason, pending_previous_status, next_recovery_check_at,
            updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )`,
        )
        .run(
          duty.id,
          seqRow.next_seq,
          duty.matterId ?? null,
          duty.targetKind,
          duty.originSessionId,
          duty.standbySessionId,
          duty.originChannelKey,
          duty.originLabel,
          duty.standbyChannelKey,
          duty.standbyLabel,
          duty.originAgent,
          duty.originProvider,
          duty.originModel ?? null,
          duty.originEffort ?? null,
          duty.standbyAgent,
          duty.standbyProvider,
          duty.standbyModel ?? null,
          duty.standbyEffort ?? null,
          duty.trustDomain ?? null,
          duty.status,
          duty.switchedAt,
          duty.recoveredAt ?? null,
          duty.returnedAt ?? null,
          duty.lastReason ?? null,
          duty.dismissedReturnAt ?? null,
          duty.pendingRequestId ?? null,
          duty.pendingAction ?? null,
          duty.pendingFromSessionId ?? null,
          duty.pendingTargetChannelKey ?? null,
          duty.pendingTargetLabel ?? null,
          duty.pendingTargetAgent ?? null,
          duty.pendingTargetProvider ?? null,
          duty.pendingTargetModel ?? null,
          duty.pendingTargetEffort ?? null,
          duty.pendingReason ?? null,
          duty.pendingPreviousStatus ?? null,
          duty.nextRecoveryCheckAt ?? null,
          duty.updatedAt,
        );
      this.db.exec('COMMIT');
      return duty;
    } catch (err) {
      this.db.exec('ROLLBACK');
      mapUniqueConstraintError(err);
    }
  }

  claimDutyForSwitch(id: string, patch: ClaimDutySwitchPatch): StandbyDuty | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `UPDATE standby_duties
           SET pending_previous_status = status,
               status = 'switching',
               pending_request_id = ?,
               pending_action = ?,
               pending_from_session_id = ?,
               pending_target_channel_key = ?,
               pending_target_label = ?,
               pending_target_agent = ?,
               pending_target_provider = ?,
               pending_target_model = ?,
               pending_target_effort = ?,
               pending_reason = ?,
               updated_at = ?
           WHERE id = ? AND status IN ('on_duty', 'origin_recovered')`,
        )
        .run(
          patch.pendingRequestId,
          patch.pendingAction,
          patch.pendingFromSessionId,
          patch.pendingTargetChannelKey,
          patch.pendingTargetLabel,
          patch.pendingTargetAgent,
          patch.pendingTargetProvider,
          patch.pendingTargetModel ?? null,
          patch.pendingTargetEffort ?? null,
          patch.pendingReason ?? null,
          patch.updatedAt,
          id,
        );
      this.db.exec('COMMIT');
      if (Number(res.changes) === 0) return undefined;
      return this.getDuty(id);
    } catch (err) {
      this.db.exec('ROLLBACK');
      mapUniqueConstraintError(err);
    }
  }

  completeDutySwitch(
    id: string,
    patch: UpdateDutyPatch,
    redirect?: StandaloneRedirectWrite,
  ): StandbyDuty | undefined {
    const entries = collectDutyPatchColumns(patch);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (entries.length > 0) {
        const sets = entries.map(([col]) => `${col} = ?`).join(', ');
        const params = entries.map(([, val]) => val);
        params.push(id);
        const res = this.db
          .prepare(`UPDATE standby_duties SET ${sets} WHERE id = ?`)
          .run(...params);
        if (Number(res.changes) === 0) {
          this.db.exec('ROLLBACK');
          return undefined;
        }
      }
      if (redirect) {
        this.writeStandaloneRedirectInTx(redirect);
      }
      this.db.exec('COMMIT');
      return this.getDuty(id);
    } catch (err) {
      this.db.exec('ROLLBACK');
      mapUniqueConstraintError(err);
    }
  }

  updateDuty(
    id: string,
    patch: UpdateDutyPatch,
    expected?: UpdateDutyExpected,
  ): StandbyDuty | undefined {
    const entries = collectDutyPatchColumns(patch);
    if (entries.length === 0) return this.getDuty(id);
    const sets = entries.map(([col]) => `${col} = ?`).join(', ');
    const params: Array<string | null> = entries.map(([, val]) => val);
    const where: string[] = ['id = ?'];
    params.push(id);
    if (expected?.status !== undefined) {
      where.push('status = ?');
      params.push(expected.status);
    }
    if (expected?.standbySessionId !== undefined) {
      where.push('standby_session_id = ?');
      params.push(expected.standbySessionId);
    }
    if (expected?.updatedAt !== undefined) {
      where.push('updated_at = ?');
      params.push(expected.updatedAt);
    }
    try {
      const res = this.db
        .prepare(`UPDATE standby_duties SET ${sets} WHERE ${where.join(' AND ')}`)
        .run(...params);
      if (Number(res.changes) === 0) return undefined;
      return this.getDuty(id);
    } catch (err) {
      mapUniqueConstraintError(err);
    }
  }

  deleteDuty(id: string): boolean {
    const res = this.db.prepare('DELETE FROM standby_duties WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  appendEvent(
    event: StandbyEventRecord,
    maxEvents = DEFAULT_MAX_STANDBY_EVENTS,
  ): StandbyEventRecord {
    const boundedMax = Math.max(10, Math.min(5000, maxEvents));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const seqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM standby_events')
        .get() as { next_seq: number };
      this.db
        .prepare(
          `INSERT INTO standby_events (
            id, seq, kind, duty_id, session_id, matter_id,
            origin_channel_key, target_channel_key, reason, detail, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.id,
          seqRow.next_seq,
          event.kind,
          event.dutyId ?? null,
          event.sessionId ?? null,
          event.matterId ?? null,
          event.originChannelKey ?? null,
          event.targetChannelKey ?? null,
          event.reason ?? null,
          event.detail ?? null,
          event.createdAt,
        );
      this.db
        .prepare(
          `DELETE FROM standby_events
           WHERE id NOT IN (
             SELECT id FROM standby_events
             ORDER BY created_at DESC, seq DESC
             LIMIT ?
           )`,
        )
        .run(boundedMax);
      this.db.exec('COMMIT');
      return event;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listEvents(limit = 50): StandbyEventRecord[] {
    const bounded = Math.max(1, Math.min(500, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM standby_events
         ORDER BY created_at DESC, seq DESC
         LIMIT ?`,
      )
      .all(bounded) as unknown as EventRow[];
    return rows.map(mapEventRow);
  }
}
