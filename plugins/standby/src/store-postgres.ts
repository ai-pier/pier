import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  DEFAULT_MAX_STANDBY_EVENTS,
  type StandbyDuty,
  type StandbyEventRecord,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
  type StandbyWorkerDuty,
} from './model.ts';
import {
  ACTIVE_DUTY_STATUS_SQL,
  collectDutyPatchColumns,
  DUTY_INSERT_COLUMNS,
  dutyInsertValues,
  hydratePolicyRow,
  hydrateWorkerStandbyRow,
  mapDutyRow,
  mapEventRow,
  mapUniqueConstraintError,
  matchesWorkerStandbyExpected,
  mergeStandbyPolicy,
  nextWorkerStandbyState,
  normalizeRedirectSessionIds,
  type DutyRow,
  type EventRow,
  type PolicyRow,
} from './store-helpers.ts';
import { initPostgresStandbySchema } from './store-schema.ts';
import type {
  ClaimDutySwitchPatch,
  CompareAndSetWorkerStandbyResult,
  ListDutiesFilter,
  ListSwitchingDutiesOptions,
  StandaloneRedirectWrite,
  StandbyStoreLike,
  UpdateDutyExpected,
  UpdateDutyOptions,
  UpdateDutyPatch,
  WorkerStandbyExpected,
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
  private readonly workerStateTable: string;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.policiesTable = q(db.schema, 'standby_policies');
    this.dutiesTable = q(db.schema, 'standby_duties');
    this.dutiesSeq = q(db.schema, 'standby_duties_seq');
    this.redirectsTable = q(db.schema, 'standby_redirects');
    this.eventsTable = q(db.schema, 'standby_events');
    this.eventsSeq = q(db.schema, 'standby_events_seq');
    this.workerStateTable = q(db.schema, 'standby_worker_state');
  }

  async init(): Promise<void> {
    await initPostgresStandbySchema(this.db, {
      policiesTable: this.policiesTable,
      dutiesTable: this.dutiesTable,
      dutiesSeq: this.dutiesSeq,
      redirectsTable: this.redirectsTable,
      eventsTable: this.eventsTable,
      eventsSeq: this.eventsSeq,
      workerStateTable: this.workerStateTable,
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

  async listActiveGroupDuties(): Promise<StandbyDuty[]> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       WHERE group_id IS NOT NULL AND status IN ('on_duty','origin_recovered')`,
    );
    return res.rows.map(mapDutyRow);
  }

  async listPendingRecoveryDuties(): Promise<StandbyDuty[]> {
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `SELECT * FROM ${this.dutiesTable}
       WHERE status = 'on_duty' AND next_recovery_check_at IS NOT NULL
       ORDER BY next_recovery_check_at ASC, seq ASC`,
    );
    return res.rows.map(mapDutyRow);
  }

  async listSwitchingDuties(options: ListSwitchingDutiesOptions = {}): Promise<StandbyDuty[]> {
    const limit = Math.max(1, Math.min(500, options.limit ?? 200));
    const afterId = options.afterId?.trim();
    const res = afterId
      ? await this.db.query<DutyRow & Record<string, unknown>>(
          `SELECT * FROM ${this.dutiesTable}
           WHERE status = 'switching' AND id > $1
           ORDER BY id ASC
           LIMIT $2`,
          [afterId, limit],
        )
      : await this.db.query<DutyRow & Record<string, unknown>>(
          `SELECT * FROM ${this.dutiesTable}
           WHERE status = 'switching'
           ORDER BY id ASC
           LIMIT $1`,
          [limit],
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

  private async deleteRedirectsForSessionsInTx(
    tx: PluginSqlExecutor,
    sessionIds: readonly string[],
  ): Promise<number> {
    const ids = normalizeRedirectSessionIds(sessionIds);
    if (ids.length === 0) return 0;
    const res = await tx.query(
      `DELETE FROM ${this.redirectsTable}
       WHERE from_session_id = ANY($1::text[])
          OR to_session_id = ANY($1::text[])
          OR root_session_id = ANY($1::text[])`,
      [ids],
    );
    return res.rowCount ?? 0;
  }

  async deleteRedirectsForSessions(sessionIds: readonly string[]): Promise<number> {
    const ids = normalizeRedirectSessionIds(sessionIds);
    if (ids.length === 0) return 0;
    return this.db.transaction((tx) => this.deleteRedirectsForSessionsInTx(tx, ids));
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
      const cols = DUTY_INSERT_COLUMNS.join(', ');
      const placeholders = DUTY_INSERT_COLUMNS.map((_, idx) => `$${idx + 1}`).join(', ');
      await this.db.query(
        `INSERT INTO ${this.dutiesTable} (${cols}) VALUES (${placeholders})`,
        dutyInsertValues(duty),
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
    options?: UpdateDutyOptions,
  ): Promise<StandbyDuty | undefined> {
    const entries = collectDutyPatchColumns(patch);
    const deleteIds = options?.deleteRedirectSessionIds ?? [];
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
        if (updated && deleteIds.length > 0) {
          await this.deleteRedirectsForSessionsInTx(tx, deleteIds);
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
    options?: UpdateDutyOptions,
  ): Promise<StandbyDuty | undefined> {
    const entries = collectDutyPatchColumns(patch);
    const deleteIds = options?.deleteRedirectSessionIds ?? [];
    if (entries.length === 0 && deleteIds.length === 0) return this.getDuty(id);
    try {
      return await this.db.transaction(async (tx) => {
        let updated: StandbyDuty | undefined;
        if (entries.length > 0) {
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
          const res = await tx.query<DutyRow & Record<string, unknown>>(
            `UPDATE ${this.dutiesTable}
             SET ${sets}
             WHERE ${where.join(' AND ')}
             RETURNING *`,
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
        if (updated && deleteIds.length > 0) {
          await this.deleteRedirectsForSessionsInTx(tx, deleteIds);
        }
        return updated;
      });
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

  async getWorkerStandby(): Promise<StandbyWorkerDuty | null> {
    const res = await this.db.query<{ state_json: string | null } & Record<string, unknown>>(
      `SELECT state_json FROM ${this.workerStateTable} WHERE id = 1`,
    );
    return hydrateWorkerStandbyRow(res.rows[0]);
  }

  async setWorkerStandby(
    state: StandbyWorkerDuty | null,
    nowIso: string,
  ): Promise<StandbyWorkerDuty | null> {
    return this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.workerStateTable} (id, state_json, updated_at)
         VALUES (1, NULL, $1)
         ON CONFLICT(id) DO NOTHING`,
        [nowIso],
      );
      const res = await tx.query<{ state_json: string | null } & Record<string, unknown>>(
        `SELECT state_json FROM ${this.workerStateTable} WHERE id = 1 FOR UPDATE`,
      );
      const current = hydrateWorkerStandbyRow(res.rows[0]);
      const next = nextWorkerStandbyState(current, state);
      await tx.query(
        `UPDATE ${this.workerStateTable} SET state_json = $1, updated_at = $2 WHERE id = 1`,
        [next ? JSON.stringify(next) : null, nowIso],
      );
      return next;
    });
  }

  async compareAndSetWorkerStandby(
    state: StandbyWorkerDuty | null,
    nowIso: string,
    expected: WorkerStandbyExpected,
  ): Promise<CompareAndSetWorkerStandbyResult> {
    return this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.workerStateTable} (id, state_json, updated_at)
         VALUES (1, NULL, $1)
         ON CONFLICT(id) DO NOTHING`,
        [nowIso],
      );
      const res = await tx.query<{ state_json: string | null } & Record<string, unknown>>(
        `SELECT state_json FROM ${this.workerStateTable} WHERE id = 1 FOR UPDATE`,
      );
      const current = hydrateWorkerStandbyRow(res.rows[0]);
      if (!matchesWorkerStandbyExpected(current, expected)) {
        return { updated: false, current };
      }
      const next = nextWorkerStandbyState(current, state);
      await tx.query(
        `UPDATE ${this.workerStateTable} SET state_json = $1, updated_at = $2 WHERE id = 1`,
        [next ? JSON.stringify(next) : null, nowIso],
      );
      return { updated: true, current: next };
    });
  }
}
