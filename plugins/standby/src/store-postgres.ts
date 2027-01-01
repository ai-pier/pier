import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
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

function q(schema: string, name: string): string {
  return `"${schema.replaceAll('"', '""')}"."${name}"`;
}

export class PostgresStandbyStore implements StandbyStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly policiesTable: string;
  private readonly dutiesTable: string;
  private readonly dutiesSeq: string;
  private readonly redirectsTable: string;
  private readonly eventsTable: string;
  private readonly eventsSeq: string;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.policiesTable = q(db.schema, 'standby_policies');
    this.dutiesTable = q(db.schema, 'standby_duties');
    this.dutiesSeq = q(db.schema, 'standby_duties_seq');
    this.redirectsTable = q(db.schema, 'standby_redirects');
    this.eventsTable = q(db.schema, 'standby_events');
    this.eventsSeq = q(db.schema, 'standby_events_seq');
  }

  async init(): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(`CREATE SEQUENCE IF NOT EXISTS ${this.dutiesSeq}`);
      await tx.query(`CREATE SEQUENCE IF NOT EXISTS ${this.eventsSeq}`);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.policiesTable} (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          policy_json TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        )
      `);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.dutiesTable} (
          id TEXT PRIMARY KEY,
          seq BIGINT NOT NULL DEFAULT nextval('${this.dutiesSeq}'),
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
        )
      `);
      for (const [col, type] of DUTY_MIGRATION_COLUMNS) {
        await tx.query(`ALTER TABLE ${this.dutiesTable} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
      }
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_duties_status_updated
          ON ${this.dutiesTable}(status, updated_at DESC, seq DESC)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_duties_origin_session
          ON ${this.dutiesTable}(origin_session_id, status)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_duties_standby_session
          ON ${this.dutiesTable}(standby_session_id, status)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_duties_matter
          ON ${this.dutiesTable}(matter_id, status)
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_duties_next_recovery
          ON ${this.dutiesTable}(next_recovery_check_at)
          WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL
      `);
      await tx.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_matter
          ON ${this.dutiesTable}(matter_id)
          WHERE matter_id IS NOT NULL AND status IN ${ACTIVE_DUTY_STATUS_SQL}
      `);
      await tx.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_origin
          ON ${this.dutiesTable}(origin_session_id)
          WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
      `);
      await tx.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS uq_standby_duties_active_standby
          ON ${this.dutiesTable}(standby_session_id)
          WHERE standby_session_id <> '' AND status IN ${ACTIVE_DUTY_STATUS_SQL}
      `);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.redirectsTable} (
          from_session_id TEXT PRIMARY KEY,
          to_session_id TEXT NOT NULL,
          root_session_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_redirects_to
          ON ${this.redirectsTable}(to_session_id)
      `);
      await tx.query(`
        INSERT INTO ${this.redirectsTable} (from_session_id, to_session_id, root_session_id, updated_at)
        SELECT origin_session_id, standby_session_id, origin_session_id, updated_at
        FROM ${this.dutiesTable}
        WHERE target_kind = 'session'
          AND status IN ('on_duty', 'origin_recovered')
          AND standby_session_id <> ''
          AND origin_session_id <> standby_session_id
        ON CONFLICT(from_session_id) DO NOTHING
      `);
      await tx.query(`
        CREATE TABLE IF NOT EXISTS ${this.eventsTable} (
          id TEXT PRIMARY KEY,
          seq BIGINT NOT NULL DEFAULT nextval('${this.eventsSeq}'),
          kind TEXT NOT NULL,
          duty_id TEXT,
          session_id TEXT,
          matter_id TEXT,
          origin_channel_key TEXT,
          target_channel_key TEXT,
          reason TEXT,
          detail TEXT,
          created_at TEXT NOT NULL
        )
      `);
      await tx.query(`
        CREATE INDEX IF NOT EXISTS idx_standby_events_created
          ON ${this.eventsTable}(created_at DESC, seq DESC)
      `);
    });
  }

  async close(): Promise<void> {
    // Pool lifecycle is owned by the Hub.
  }

  async getPolicy(): Promise<StandbyPolicy> {
    const res = await this.db.query<PolicyRow & Record<string, unknown>>(
      `SELECT id, policy_json, revision, updated_at FROM ${this.policiesTable} WHERE id = 1`,
    );
    return hydratePolicyRow(res.rows[0]);
  }

  async updatePolicy(patch: StandbyPolicyPutInput, nowIso: string): Promise<StandbyPolicy> {
    return this.db.transaction(async (tx) => {
      const res = await tx.query<PolicyRow & Record<string, unknown>>(
        `SELECT id, policy_json, revision, updated_at
         FROM ${this.policiesTable}
         WHERE id = 1
         FOR UPDATE`,
      );
      const current = hydratePolicyRow(res.rows[0]);
      if (patch.expectedRevision !== undefined && current.revision !== patch.expectedRevision) {
        throw new PierError('revision_conflict', '顶班配置已被其他操作更新，请刷新后重试。', 409);
      }
      const next = mergeStandbyPolicy(current, patch, nowIso);
      await tx.query(
        `INSERT INTO ${this.policiesTable} (id, policy_json, revision, updated_at)
         VALUES (1, $1, $2, $3)
         ON CONFLICT(id) DO UPDATE SET
           policy_json = EXCLUDED.policy_json,
           revision = EXCLUDED.revision,
           updated_at = EXCLUDED.updated_at`,
        [JSON.stringify(next), next.revision, nowIso],
      );
      return next;
    });
  }

  async getDuty(id: string): Promise<StandbyDuty | undefined> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
  }

  async getActiveDutyBySession(sessionId: string): Promise<StandbyDuty | undefined> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
         AND (standby_session_id = $1 OR origin_session_id = $1)
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
      [sessionId],
    );
    return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
  }

  async getActiveDutyByMatter(matterId: string): Promise<StandbyDuty | undefined> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       WHERE status IN ${ACTIVE_DUTY_STATUS_SQL}
         AND matter_id = $1
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
      [matterId],
    );
    return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
  }

  async listPendingRecoveryDuties(): Promise<StandbyDuty[]> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL
       ORDER BY next_recovery_check_at ASC, seq ASC`,
    );
    return res.rows.map(mapDutyRow);
  }

  async getLatestStandaloneRedirect(
    fromSessionId: string,
  ): Promise<{ targetSessionId: string; reason: string } | undefined> {
    const res = await this.db.query<{ to_session_id: string } & Record<string, unknown>>(
      `SELECT to_session_id FROM ${this.redirectsTable} WHERE from_session_id = $1`,
      [fromSessionId],
    );
    const target = res.rows[0]?.to_session_id;
    if (!target || target === fromSessionId) return undefined;
    return {
      targetSessionId: target,
      reason: 'standby_session_handover',
    };
  }

  private async writeStandaloneRedirectInTx(
    tx: PluginSqlExecutor,
    input: StandaloneRedirectWrite,
  ): Promise<void> {
    if (!input.fromSessionId || !input.toSessionId || input.fromSessionId === input.toSessionId) {
      return;
    }
    await tx.query(
      `INSERT INTO ${this.redirectsTable} (from_session_id, to_session_id, root_session_id, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT(from_session_id) DO UPDATE SET
         to_session_id = EXCLUDED.to_session_id,
         root_session_id = EXCLUDED.root_session_id,
         updated_at = EXCLUDED.updated_at`,
      [input.fromSessionId, input.toSessionId, input.rootSessionId, input.updatedAt],
    );
    await tx.query(
      `UPDATE ${this.redirectsTable}
       SET to_session_id = $1, updated_at = $2
       WHERE to_session_id = $3 AND from_session_id <> $1`,
      [input.toSessionId, input.updatedAt, input.fromSessionId],
    );
    await tx.query(`DELETE FROM ${this.redirectsTable} WHERE from_session_id = $1`, [
      input.toSessionId,
    ]);
  }

  async upsertStandaloneRedirect(input: StandaloneRedirectWrite): Promise<void> {
    await this.db.transaction((tx) => this.writeStandaloneRedirectInTx(tx, input));
  }

  async listDuties(filter: ListDutiesFilter = {}): Promise<StandbyDuty[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.statuses && filter.statuses.length > 0) {
      params.push([...filter.statuses]);
      clauses.push(`status = ANY($${params.length}::text[])`);
    }
    if (filter.sessionId) {
      params.push(filter.sessionId);
      clauses.push(
        `(origin_session_id = $${params.length} OR standby_session_id = $${params.length})`,
      );
    }
    if (filter.matterId) {
      params.push(filter.matterId);
      clauses.push(`matter_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    params.push(limit);
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       ${where}
       ORDER BY updated_at DESC, seq DESC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapDutyRow);
  }

  async createDuty(duty: StandbyDuty): Promise<StandbyDuty> {
    try {
      await this.db.query(
        `INSERT INTO ${this.dutiesTable} (
          id, matter_id, target_kind, origin_session_id, standby_session_id,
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
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
          $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
          $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37
        )`,
        [
          duty.id,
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
        ],
      );
      return duty;
    } catch (err) {
      mapUniqueConstraintError(err);
    }
  }

  async claimDutyForSwitch(
    id: string,
    patch: ClaimDutySwitchPatch,
  ): Promise<StandbyDuty | undefined> {
    try {
      const res = await this.db.query<DutyRow & Record<string, unknown>>(
        `UPDATE ${this.dutiesTable}
         SET pending_previous_status = status,
             status = 'switching',
             pending_request_id = $1,
             pending_action = $2,
             pending_from_session_id = $3,
             pending_target_channel_key = $4,
             pending_target_label = $5,
             pending_target_agent = $6,
             pending_target_provider = $7,
             pending_target_model = $8,
             pending_target_effort = $9,
             pending_reason = $10,
             updated_at = $11
         WHERE id = $12 AND status IN ('on_duty', 'origin_recovered')
         RETURNING *`,
        [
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
        ],
      );
      return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
    } catch (err) {
      mapUniqueConstraintError(err);
    }
  }

  async completeDutySwitch(
    id: string,
    patch: UpdateDutyPatch,
    redirect?: StandaloneRedirectWrite,
  ): Promise<StandbyDuty | undefined> {
    const entries = collectDutyPatchColumns(patch);
    try {
      return await this.db.transaction(async (tx) => {
        let updated: StandbyDuty | undefined;
        if (entries.length > 0) {
          const sets = entries.map(([col], idx) => `${col} = $${idx + 1}`).join(', ');
          const params: unknown[] = entries.map(([, val]) => val);
          params.push(id);
          const res = await tx.query<DutyRow & Record<string, unknown>>(
            `UPDATE ${this.dutiesTable} SET ${sets} WHERE id = $${params.length} RETURNING *`,
            params,
          );
          if (!res.rows[0]) return undefined;
          updated = mapDutyRow(res.rows[0]);
        } else {
          const res = await tx.query<DutyRow & Record<string, unknown>>(
            `SELECT * FROM ${this.dutiesTable} WHERE id = $1`,
            [id],
          );
          updated = res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
        }
        if (updated && redirect) {
          await this.writeStandaloneRedirectInTx(tx, redirect);
        }
        return updated;
      });
    } catch (err) {
      mapUniqueConstraintError(err);
    }
  }

  async updateDuty(
    id: string,
    patch: UpdateDutyPatch,
    expected?: UpdateDutyExpected,
  ): Promise<StandbyDuty | undefined> {
    const entries = collectDutyPatchColumns(patch);
    if (entries.length === 0) return this.getDuty(id);
    const sets = entries.map(([col], idx) => `${col} = $${idx + 1}`).join(', ');
    const params: unknown[] = entries.map(([, val]) => val);
    const pushWhere = (col: string, val: string): string => {
      params.push(val);
      return `${col} = $${params.length}`;
    };
    const where: string[] = [pushWhere('id', id)];
    if (expected?.status !== undefined) {
      where.push(pushWhere('status', expected.status));
    }
    if (expected?.standbySessionId !== undefined) {
      where.push(pushWhere('standby_session_id', expected.standbySessionId));
    }
    if (expected?.updatedAt !== undefined) {
      where.push(pushWhere('updated_at', expected.updatedAt));
    }
    try {
      const res = await this.db.query<DutyRow & Record<string, unknown>>(
        `UPDATE ${this.dutiesTable}
         SET ${sets}
         WHERE ${where.join(' AND ')}
         RETURNING *`,
        params,
      );
      return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
    } catch (err) {
      mapUniqueConstraintError(err);
    }
  }

  async deleteDuty(id: string): Promise<boolean> {
    const res = await this.db.query(`DELETE FROM ${this.dutiesTable} WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async appendEvent(
    event: StandbyEventRecord,
    maxEvents = DEFAULT_MAX_STANDBY_EVENTS,
  ): Promise<StandbyEventRecord> {
    const boundedMax = Math.max(10, Math.min(5000, maxEvents));
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.eventsTable} (
          id, kind, duty_id, session_id, matter_id,
          origin_channel_key, target_channel_key, reason, detail, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          event.id,
          event.kind,
          event.dutyId ?? null,
          event.sessionId ?? null,
          event.matterId ?? null,
          event.originChannelKey ?? null,
          event.targetChannelKey ?? null,
          event.reason ?? null,
          event.detail ?? null,
          event.createdAt,
        ],
      );
      await tx.query(
        `DELETE FROM ${this.eventsTable}
         WHERE id NOT IN (
           SELECT id FROM ${this.eventsTable}
           ORDER BY created_at DESC, seq DESC
           LIMIT $1
         )`,
        [boundedMax],
      );
    });
    return event;
  }

  async listEvents(limit = 50): Promise<StandbyEventRecord[]> {
    const bounded = Math.max(1, Math.min(500, limit));
    const res = await this.db.query<EventRow & Record<string, unknown>>(
      `SELECT * FROM ${this.eventsTable}
       ORDER BY created_at DESC, seq DESC
       LIMIT $1`,
      [bounded],
    );
    return res.rows.map(mapEventRow);
  }
}
