import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import type { MatterDelegation } from './model.ts';
import { classifyParentEscalationRaisedBy } from './parent-escalation-format.ts';
import { mapDelegation } from './store-logic.ts';
import type { DelegationRow } from './store-types.ts';

export interface EscalationAlertClaimResult {
  claimed: boolean;
  previousRevision: number | null;
}

export function ensureEscalationAlertColumnSqlite(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info('matter_delegations')").all() as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === 'escalation_alerted_revision')) {
    db.exec('ALTER TABLE matter_delegations ADD COLUMN escalation_alerted_revision INTEGER');
  }
}

export async function migrateEscalationAlertPostgresV34(
  tx: PluginSqlExecutor,
  tables: { migrations: string; delegations: string },
): Promise<void> {
  const applied = await tx.query<{ version: number | string }>(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 34`,
  );
  if (applied.rows.length > 0) return;
  await tx.query(
    `ALTER TABLE ${tables.delegations}
       ADD COLUMN IF NOT EXISTS escalation_alerted_revision INTEGER`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 34, '034_matters_escalation_alerted_revision')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

/**
 * Atomically claim the single-hop parent escalation alert for `(id, escalationRevision)`.
 * Strictly at-most-once across restarts and concurrent instances.
 */
export function claimDelegationEscalationAlertSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
): EscalationAlertClaimResult {
  if (!Number.isInteger(escalationRevision) || escalationRevision <= 0) {
    return { claimed: false, previousRevision: null };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare(
        `SELECT escalation_alerted_revision
           FROM matter_delegations
          WHERE id = ?
            AND status = 'needs-human'
            AND escalation_revision = ?
            AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < ?)`,
      )
      .get(id, escalationRevision, escalationRevision) as
      | { escalation_alerted_revision: number | null }
      | undefined;
    if (!existing) {
      db.exec('COMMIT');
      return { claimed: false, previousRevision: null };
    }
    const res = db
      .prepare(
        `UPDATE matter_delegations
            SET escalation_alerted_revision = ?
          WHERE id = ?
            AND status = 'needs-human'
            AND escalation_revision = ?
            AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < ?)`,
      )
      .run(escalationRevision, id, escalationRevision, escalationRevision);
    db.exec('COMMIT');
    return {
      claimed: Number(res.changes) === 1,
      previousRevision:
        existing.escalation_alerted_revision === null
          ? null
          : Number(existing.escalation_alerted_revision),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function claimDelegationEscalationAlertPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  id: string,
  escalationRevision: number,
): Promise<EscalationAlertClaimResult> {
  if (!Number.isInteger(escalationRevision) || escalationRevision <= 0) {
    return { claimed: false, previousRevision: null };
  }
  return db.transaction(async (tx) => {
    const existing = await tx.query<{ escalation_alerted_revision: number | string | null }>(
      `SELECT escalation_alerted_revision
         FROM ${tables.delegations}
        WHERE id = $1
          AND status = 'needs-human'
          AND escalation_revision = $2
          AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < $3)
        FOR UPDATE`,
      [id, escalationRevision, escalationRevision],
    );
    const row = existing.rows[0];
    if (!row) return { claimed: false, previousRevision: null };
    const res = await tx.query(
      `UPDATE ${tables.delegations}
          SET escalation_alerted_revision = $1
        WHERE id = $2
          AND status = 'needs-human'
          AND escalation_revision = $3
          AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < $4)`,
      [escalationRevision, id, escalationRevision, escalationRevision],
    );
    return {
      claimed: (res.rowCount ?? 0) === 1,
      previousRevision:
        row.escalation_alerted_revision === null ? null : Number(row.escalation_alerted_revision),
    };
  });
}

/**
 * Roll back a claimed escalation alert ONLY when a definite pre-delivery transient rejection
 * (`send_in_progress`, `server_shutting_down`, `broker_detached`) prevented native dispatch.
 */
export function releaseDelegationEscalationAlertSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
  previousRevision: number | null,
): void {
  db.prepare(
    `UPDATE matter_delegations
        SET escalation_alerted_revision = ?
      WHERE id = ?
        AND escalation_alerted_revision = ?`,
  ).run(previousRevision, id, escalationRevision);
}

export async function releaseDelegationEscalationAlertPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  id: string,
  escalationRevision: number,
  previousRevision: number | null,
): Promise<void> {
  await db.query(
    `UPDATE ${tables.delegations}
        SET escalation_alerted_revision = $1
      WHERE id = $2
        AND escalation_alerted_revision = $3`,
    [previousRevision, id, escalationRevision],
  );
}

export function listUnalertedSystemEscalationsSqlite(db: DatabaseSync): MatterDelegation[] {
  const rows = db
    .prepare(
      `SELECT *
         FROM matter_delegations
        WHERE status = 'needs-human'
          AND escalation_revision > 0
          AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < escalation_revision)
        ORDER BY updated_at ASC, id ASC`,
    )
    .all() as unknown as DelegationRow[];
  return rows.map(mapDelegation).filter((d) => classifyParentEscalationRaisedBy(d) !== undefined);
}

export async function listUnalertedSystemEscalationsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
): Promise<MatterDelegation[]> {
  const res = await db.query<DelegationRow>(
    `SELECT *
       FROM ${tables.delegations}
      WHERE status = 'needs-human'
        AND escalation_revision > 0
        AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < escalation_revision)
      ORDER BY updated_at ASC, id ASC`,
  );
  return res.rows
    .map(mapDelegation)
    .filter((d) => classifyParentEscalationRaisedBy(d) !== undefined);
}
