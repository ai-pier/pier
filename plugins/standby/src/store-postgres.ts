import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  DEFAULT_MAX_STANDBY_EVENTS,
  type StandbyDuty,
  type StandbyEventRecord,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
} from './model.ts';
import {
  hydratePolicyRow,
  mapDutyRow,
  mapEventRow,
  mergeStandbyPolicy,
  type DutyRow,
  type EventRow,
  type PolicyRow,
} from './store-helpers.ts';
import type { ListDutiesFilter, StandbyStoreLike, UpdateDutyPatch } from './store-types.ts';

function q(schema: string, name: string): string {
  return `"${schema.replaceAll('"', '""')}"."${name}"`;
}

export class PostgresStandbyStore implements StandbyStoreLike {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly policiesTable: string;
  private readonly dutiesTable: string;
  private readonly dutiesSeq: string;
  private readonly eventsTable: string;
  private readonly eventsSeq: string;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.policiesTable = q(db.schema, 'standby_policies');
    this.dutiesTable = q(db.schema, 'standby_duties');
    this.dutiesSeq = q(db.schema, 'standby_duties_seq');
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
          updated_at TEXT NOT NULL
        )
      `);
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
       WHERE status IN ('on_duty', 'origin_recovered')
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
       WHERE status IN ('on_duty', 'origin_recovered')
         AND matter_id = $1
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
      [matterId],
    );
    return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
  }

  async getLatestStandaloneRedirect(
    fromSessionId: string,
  ): Promise<{ targetSessionId: string; reason: string } | undefined> {
    const res = await this.db.query<{ standby_session_id: string } & Record<string, unknown>>(
      `SELECT standby_session_id FROM ${this.dutiesTable}
       WHERE target_kind = 'session'
         AND origin_session_id = $1
         AND status IN ('on_duty', 'origin_recovered')
       ORDER BY updated_at DESC, seq DESC
       LIMIT 1`,
      [fromSessionId],
    );
    const target = res.rows[0]?.standby_session_id;
    if (!target || target === fromSessionId) return undefined;
    return {
      targetSessionId: target,
      reason: 'standby_session_handover',
    };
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
    await this.db.query(
      `INSERT INTO ${this.dutiesTable} (
        id, matter_id, target_kind, origin_session_id, standby_session_id,
        origin_channel_key, origin_label, standby_channel_key, standby_label,
        origin_agent, origin_provider, origin_model, origin_effort,
        standby_agent, standby_provider, standby_model, standby_effort,
        trust_domain, status, switched_at, recovered_at, returned_at,
        last_reason, dismissed_return_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
        $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25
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
        duty.updatedAt,
      ],
    );
    return duty;
  }

  async updateDuty(id: string, patch: UpdateDutyPatch): Promise<StandbyDuty | undefined> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const setField = (col: string, val: string | null | undefined) => {
      if (val !== undefined) {
        params.push(val);
        sets.push(`${col} = $${params.length}`);
      }
    };
    setField('standby_session_id', patch.standbySessionId);
    setField('standby_channel_key', patch.standbyChannelKey);
    setField('standby_label', patch.standbyLabel);
    setField('standby_agent', patch.standbyAgent);
    setField('standby_provider', patch.standbyProvider);
    setField('standby_model', patch.standbyModel);
    setField('standby_effort', patch.standbyEffort);
    setField('status', patch.status);
    setField('switched_at', patch.switchedAt);
    setField('recovered_at', patch.recoveredAt);
    setField('returned_at', patch.returnedAt);
    setField('last_reason', patch.lastReason);
    setField('dismissed_return_at', patch.dismissedReturnAt);
    setField('updated_at', patch.updatedAt);
    if (sets.length === 0) return this.getDuty(id);
    params.push(id);
    const res = await this.db.query<DutyRow & Record<string, unknown>>(
      `UPDATE ${this.dutiesTable}
       SET ${sets.join(', ')}
       WHERE id = $${params.length}
       RETURNING *`,
      params,
    );
    return res.rows[0] ? mapDutyRow(res.rows[0]) : undefined;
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
