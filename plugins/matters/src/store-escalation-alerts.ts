import { randomUUID } from 'node:crypto';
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
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('escalation_alerted_revision')) {
    db.exec('ALTER TABLE matter_delegations ADD COLUMN escalation_alerted_revision INTEGER');
  }
  if (!names.has('escalation_alert_state')) {
    db.exec('ALTER TABLE matter_delegations ADD COLUMN escalation_alert_state TEXT');
    db.exec(
      `UPDATE matter_delegations
          SET escalation_alert_state = 'delivered'
        WHERE escalation_alerted_revision IS NOT NULL
          AND escalation_alert_state IS NULL`,
    );
  }
  if (!names.has('escalation_alert_request_id')) {
    db.exec('ALTER TABLE matter_delegations ADD COLUMN escalation_alert_request_id TEXT');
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

export async function migrateEscalationAlertStatePostgresV35(
  tx: PluginSqlExecutor,
  tables: { migrations: string; delegations: string },
): Promise<void> {
  const applied = await tx.query<{ version: number | string }>(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 35`,
  );
  if (applied.rows.length > 0) return;
  await tx.query(
    `ALTER TABLE ${tables.delegations}
       ADD COLUMN IF NOT EXISTS escalation_alert_state TEXT,
       ADD COLUMN IF NOT EXISTS escalation_alert_request_id TEXT`,
  );
  await tx.query(
    `UPDATE ${tables.delegations}
        SET escalation_alert_state = 'delivered'
      WHERE escalation_alerted_revision IS NOT NULL
        AND escalation_alert_state IS NULL`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 35, '035_matters_escalation_alert_state_and_request_id')
     ON CONFLICT (plugin_id, version) DO NOTHING`,
  );
}

/**
 * Atomically claim the single-hop parent escalation alert for `(id, escalationRevision)` in
 * `claimed` state alongside the deterministic `requestId` used for SendJournal reconciliation.
 * Strictly at-most-once across restarts and concurrent instances.
 */
export function claimDelegationEscalationAlertSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
  requestId?: string,
): EscalationAlertClaimResult {
  if (!Number.isInteger(escalationRevision) || escalationRevision <= 0) {
    return { claimed: false, previousRevision: null };
  }
  const alertRequestId = requestId?.trim() || randomUUID();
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
            SET escalation_alerted_revision = ?,
                escalation_alert_state = 'claimed',
                escalation_alert_request_id = ?
          WHERE id = ?
            AND status = 'needs-human'
            AND escalation_revision = ?
            AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < ?)`,
      )
      .run(escalationRevision, alertRequestId, id, escalationRevision, escalationRevision);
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
  requestId?: string,
): Promise<EscalationAlertClaimResult> {
  if (!Number.isInteger(escalationRevision) || escalationRevision <= 0) {
    return { claimed: false, previousRevision: null };
  }
  const alertRequestId = requestId?.trim() || randomUUID();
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
          SET escalation_alerted_revision = $1,
              escalation_alert_state = 'claimed',
              escalation_alert_request_id = $2
        WHERE id = $3
          AND status = 'needs-human'
          AND escalation_revision = $4
          AND (escalation_alerted_revision IS NULL OR escalation_alerted_revision < $5)`,
      [escalationRevision, alertRequestId, id, escalationRevision, escalationRevision],
    );
    return {
      claimed: (res.rowCount ?? 0) === 1,
      previousRevision:
        row.escalation_alerted_revision === null ? null : Number(row.escalation_alerted_revision),
    };
  });
}

function transitionClaimedAlertStateSqlite(
  db: DatabaseSync,
  targetState: 'delivered' | 'failed',
  id: string,
  escalationRevision: number,
  requestId: string,
): boolean {
  const res = db
    .prepare(
      `UPDATE matter_delegations
          SET escalation_alert_state = ?
        WHERE id = ?
          AND escalation_alerted_revision = ?
          AND escalation_alert_request_id = ?
          AND escalation_alert_state = 'claimed'`,
    )
    .run(targetState, id, escalationRevision, requestId);
  return Number(res.changes) === 1;
}

async function transitionClaimedAlertStatePostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  targetState: 'delivered' | 'failed',
  id: string,
  escalationRevision: number,
  requestId: string,
): Promise<boolean> {
  const res = await db.query(
    `UPDATE ${tables.delegations}
        SET escalation_alert_state = $1
      WHERE id = $2
        AND escalation_alerted_revision = $3
        AND escalation_alert_request_id = $4
        AND escalation_alert_state = 'claimed'`,
    [targetState, id, escalationRevision, requestId],
  );
  return (res.rowCount ?? 0) === 1;
}

export function markDelegationEscalationAlertDeliveredSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
  requestId: string,
): boolean {
  return transitionClaimedAlertStateSqlite(db, 'delivered', id, escalationRevision, requestId);
}

export function markDelegationEscalationAlertDeliveredPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  id: string,
  escalationRevision: number,
  requestId: string,
): Promise<boolean> {
  return transitionClaimedAlertStatePostgres(
    db,
    tables,
    'delivered',
    id,
    escalationRevision,
    requestId,
  );
}

export function markDelegationEscalationAlertFailedSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
  requestId: string,
): boolean {
  return transitionClaimedAlertStateSqlite(db, 'failed', id, escalationRevision, requestId);
}

export function markDelegationEscalationAlertFailedPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  id: string,
  escalationRevision: number,
  requestId: string,
): Promise<boolean> {
  return transitionClaimedAlertStatePostgres(
    db,
    tables,
    'failed',
    id,
    escalationRevision,
    requestId,
  );
}

/**
 * Roll back a `claimed` escalation alert ONLY when a definite pre-delivery transient rejection
 * (`isTransientCallbackFailure`) or shutdown cancellation prevented native dispatch.
 * Never rolls back an already-delivered alert or a mismatched `requestId`.
 */
export function releaseDelegationEscalationAlertSqlite(
  db: DatabaseSync,
  id: string,
  escalationRevision: number,
  previousRevision: number | null,
  requestId?: string,
): void {
  const restoredState = previousRevision === null ? null : 'delivered';
  if (requestId) {
    db.prepare(
      `UPDATE matter_delegations
          SET escalation_alerted_revision = ?,
              escalation_alert_state = ?,
              escalation_alert_request_id = NULL
        WHERE id = ?
          AND escalation_alerted_revision = ?
          AND escalation_alert_state = 'claimed'
          AND escalation_alert_request_id = ?`,
    ).run(previousRevision, restoredState, id, escalationRevision, requestId);
    return;
  }
  db.prepare(
    `UPDATE matter_delegations
        SET escalation_alerted_revision = ?,
            escalation_alert_state = ?,
            escalation_alert_request_id = NULL
      WHERE id = ?
        AND escalation_alerted_revision = ?
        AND escalation_alert_state = 'claimed'`,
  ).run(previousRevision, restoredState, id, escalationRevision);
}

export async function releaseDelegationEscalationAlertPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
  id: string,
  escalationRevision: number,
  previousRevision: number | null,
  requestId?: string,
): Promise<void> {
  const restoredState = previousRevision === null ? null : 'delivered';
  if (requestId) {
    await db.query(
      `UPDATE ${tables.delegations}
          SET escalation_alerted_revision = $1,
              escalation_alert_state = $2,
              escalation_alert_request_id = NULL
        WHERE id = $3
          AND escalation_alerted_revision = $4
          AND escalation_alert_state = 'claimed'
          AND escalation_alert_request_id = $5`,
      [previousRevision, restoredState, id, escalationRevision, requestId],
    );
    return;
  }
  await db.query(
    `UPDATE ${tables.delegations}
        SET escalation_alerted_revision = $1,
            escalation_alert_state = $2,
            escalation_alert_request_id = NULL
      WHERE id = $3
        AND escalation_alerted_revision = $4
        AND escalation_alert_state = 'claimed'`,
    [previousRevision, restoredState, id, escalationRevision],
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

export function listClaimedEscalationAlertsSqlite(db: DatabaseSync): MatterDelegation[] {
  const rows = db
    .prepare(
      `SELECT *
         FROM matter_delegations
        WHERE status = 'needs-human'
          AND escalation_revision > 0
          AND escalation_alerted_revision = escalation_revision
          AND escalation_alert_state = 'claimed'
        ORDER BY updated_at ASC, id ASC`,
    )
    .all() as unknown as DelegationRow[];
  return rows.map(mapDelegation).filter((d) => classifyParentEscalationRaisedBy(d) !== undefined);
}

export async function listClaimedEscalationAlertsPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { delegations: string },
): Promise<MatterDelegation[]> {
  const res = await db.query<DelegationRow>(
    `SELECT *
       FROM ${tables.delegations}
      WHERE status = 'needs-human'
        AND escalation_revision > 0
        AND escalation_alerted_revision = escalation_revision
        AND escalation_alert_state = 'claimed'
      ORDER BY updated_at ASC, id ASC`,
  );
  return res.rows
    .map(mapDelegation)
    .filter((d) => classifyParentEscalationRaisedBy(d) !== undefined);
}
