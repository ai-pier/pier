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
  hydratePolicyRow,
  mapDutyRow,
  mapEventRow,
  mergeStandbyPolicy,
  resolveStandbyDataDir,
  standbyDatabaseFile,
  type DutyRow,
  type EventRow,
  type PolicyRow,
} from './store-helpers.ts';
import type { ListDutiesFilter, StandbyStoreLike, UpdateDutyPatch } from './store-types.ts';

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
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_standby_duties_status_updated
        ON standby_duties(status, updated_at DESC, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_origin_session
        ON standby_duties(origin_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_standby_session
        ON standby_duties(standby_session_id, status);
      CREATE INDEX IF NOT EXISTS idx_standby_duties_matter
        ON standby_duties(matter_id, status);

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
         WHERE status IN ('on_duty', 'origin_recovered')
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
         WHERE status IN ('on_duty', 'origin_recovered')
           AND matter_id = ?
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(matterId) as DutyRow | undefined;
    return row ? mapDutyRow(row) : undefined;
  }

  getLatestStandaloneRedirect(
    fromSessionId: string,
  ): { targetSessionId: string; reason: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT standby_session_id FROM standby_duties
         WHERE target_kind = 'session'
           AND origin_session_id = ?
           AND status IN ('on_duty', 'origin_recovered')
         ORDER BY updated_at DESC, seq DESC
         LIMIT 1`,
      )
      .get(fromSessionId) as { standby_session_id: string } | undefined;
    if (!row?.standby_session_id || row.standby_session_id === fromSessionId) return undefined;
    return {
      targetSessionId: row.standby_session_id,
      reason: 'standby_session_handover',
    };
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
            last_reason, dismissed_return_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          duty.updatedAt,
        );
      this.db.exec('COMMIT');
      return duty;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateDuty(id: string, patch: UpdateDutyPatch): StandbyDuty | undefined {
    const sets: string[] = [];
    const params: Array<string | null> = [];
    const setField = (col: string, val: string | null | undefined) => {
      if (val !== undefined) {
        sets.push(`${col} = ?`);
        params.push(val);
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
    const res = this.db
      .prepare(`UPDATE standby_duties SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return undefined;
    return this.getDuty(id);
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
