import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import { delegationStatuses, type DelegationStatus, type MatterDelegation } from './model.ts';
import { mapDelegation } from './store-logic.ts';
import type { DelegationRow } from './store-types.ts';

export const COMPACT_TERMINAL_GOAL_CHARS = 200;

export type CompactTerminalDelegationRow = {
  id: string;
  matter_id: string;
  supervisor_session_id: string;
  child_session_id: string;
  goal: string;
  status: string;
  dispatch_mode: MatterDelegation['dispatchMode'];
  auto_rounds: number | string;
  max_auto_rounds: number | string;
  escalation_revision?: number | string;
  input_rev: number | string;
  pending_callback: number | boolean;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_repo_root: string | null;
  worktree_managed: number | boolean;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const COMPACT_TERMINAL_COLUMNS = `
  id,
  matter_id,
  supervisor_session_id,
  child_session_id,
  substr(goal, 1, ${COMPACT_TERMINAL_GOAL_CHARS + 1}) AS goal,
  status,
  dispatch_mode,
  auto_rounds,
  max_auto_rounds,
  escalation_revision,
  input_rev,
  pending_callback,
  worktree_path,
  worktree_branch,
  worktree_repo_root,
  worktree_managed,
  created_at,
  updated_at,
  completed_at
`;

export function truncateCompactGoal(goal: string): string {
  return goal.length > COMPACT_TERMINAL_GOAL_CHARS
    ? `${goal.slice(0, COMPACT_TERMINAL_GOAL_CHARS)}…`
    : goal;
}

export function mapCompactTerminalDelegation(row: CompactTerminalDelegationRow): MatterDelegation {
  const status = (
    delegationStatuses.includes(row.status as DelegationStatus) ? row.status : 'completed'
  ) as DelegationStatus;
  const pendingCallback =
    typeof row.pending_callback === 'boolean'
      ? row.pending_callback
      : Number(row.pending_callback) === 1;
  const worktreeManaged = Boolean(row.worktree_managed);
  return {
    id: row.id,
    matterId: row.matter_id,
    supervisorSessionId: row.supervisor_session_id,
    childSessionId: row.child_session_id,
    goal: truncateCompactGoal(row.goal),
    status,
    ...(row.dispatch_mode !== undefined && { dispatchMode: row.dispatch_mode }),
    autoRounds: Number(row.auto_rounds),
    maxAutoRounds: Number(row.max_auto_rounds),
    escalationRevision: Number(row.escalation_revision ?? 0),
    inputRev: Number(row.input_rev),
    pendingCallback,
    ...(row.worktree_path && { worktreePath: row.worktree_path }),
    ...(row.worktree_branch && { worktreeBranch: row.worktree_branch }),
    ...(row.worktree_repo_root && { worktreeRepoRoot: row.worktree_repo_root }),
    worktreeManaged,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at && { completedAt: row.completed_at }),
  };
}

export function compareCompactTerminalOrder(a: MatterDelegation, b: MatterDelegation): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Ensures SQLite partial indexes covering open delegations (including `needs-human`),
 * worktree-managed terminal delegations, and per-tuple compact terminal ranking.
 */
export function ensureCompactAndAttentionIndexesSqlite(db: DatabaseSync): void {
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_open_status_updated
       ON matter_delegations(status, updated_at DESC, created_at ASC)
       WHERE status NOT IN ('completed', 'cancelled')`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_needs_human
       ON matter_delegations(updated_at DESC, created_at ASC)
       WHERE status = 'needs-human'`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_worktree_terminal
       ON matter_delegations(updated_at DESC, created_at ASC)
       WHERE status IN ('completed', 'cancelled') AND worktree_managed = 1`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS matter_delegations_compact_terminal_v1
       ON matter_delegations(
         matter_id,
         supervisor_session_id,
         child_session_id,
         unixepoch(
           COALESCE(
             NULLIF(trim(completed_at, char(32, 9, 10, 13)), ''),
             trim(updated_at, char(32, 9, 10, 13))
           ),
           'subsec'
         ) DESC,
         unixepoch(trim(updated_at, char(32, 9, 10, 13)), 'subsec') DESC,
         unixepoch(trim(created_at, char(32, 9, 10, 13)), 'subsec') DESC,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
}

/**
 * Idempotent PostgreSQL migration v27: creates symmetric partial indexes for open/needs-human
 * lookups, worktree-managed terminal rows, and per-tuple compact terminal projection.
 */
export async function migrateCompactAndAttentionIndexesPostgresV27(
  tx: PluginSqlExecutor,
  tables: { migrations: string; delegations: string; isoEpochMsFn: string },
): Promise<void> {
  const applied = await tx.query(
    `SELECT version FROM ${tables.migrations} WHERE plugin_id = 'matters' AND version = 27`,
  );
  if (applied.rows.length) return;

  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_open_status_updated
       ON ${tables.delegations}(status, updated_at DESC, created_at ASC)
       WHERE status NOT IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_needs_human
       ON ${tables.delegations}(updated_at DESC, created_at ASC)
       WHERE status = 'needs-human'`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_worktree_terminal
       ON ${tables.delegations}(updated_at DESC, created_at ASC)
       WHERE status IN ('completed', 'cancelled') AND worktree_managed = TRUE`,
  );
  await tx.query(
    `CREATE INDEX IF NOT EXISTS idx_pier_matters_delegations_compact_terminal_v1
       ON ${tables.delegations}(
         matter_id,
         supervisor_session_id,
         child_session_id,
         ${tables.isoEpochMsFn}(COALESCE(NULLIF(btrim(completed_at, E' \\t\\r\\n'), ''), btrim(updated_at, E' \\t\\r\\n'))) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(updated_at, E' \\t\\r\\n')) DESC NULLS LAST,
         ${tables.isoEpochMsFn}(btrim(created_at, E' \\t\\r\\n')) DESC NULLS LAST,
         id ASC
       )
       WHERE status IN ('completed', 'cancelled')`,
  );
  await tx.query(
    `INSERT INTO ${tables.migrations} (plugin_id, version, name)
     VALUES ('matters', 27, '027_delegations_compact_and_attention_indexes')`,
  );
}

/**
 * SQL-level compact delegation projection for SQLite (`?compact=1`), semantically identical
 * to running `compactWorkspaceSnapshot()` over a full `listDelegations()` scan without
 * loading historical terminal rows or parsing their large JSON columns.
 */
export function loadCompactDelegationsSqlite(db: DatabaseSync): MatterDelegation[] {
  const openRows = db
    .prepare(
      `SELECT * FROM matter_delegations
        WHERE status NOT IN ('completed', 'cancelled')
        ORDER BY updated_at DESC, created_at ASC`,
    )
    .all() as unknown as DelegationRow[];
  const openDelegations = openRows.map(mapDelegation);

  const worktreeRows = db
    .prepare(
      `SELECT ${COMPACT_TERMINAL_COLUMNS}
         FROM matter_delegations
        WHERE status IN ('completed', 'cancelled') AND worktree_managed = 1
        ORDER BY updated_at DESC, created_at ASC`,
    )
    .all() as unknown as CompactTerminalDelegationRow[];
  const worktreeTerminalById = new Map<string, MatterDelegation>();
  for (const row of worktreeRows) {
    const mapped = mapCompactTerminalDelegation(row);
    worktreeTerminalById.set(mapped.id, mapped);
  }

  const bestRows = db
    .prepare(
      `WITH ranked AS (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY matter_id, supervisor_session_id, child_session_id
                  ORDER BY
                    unixepoch(
                      COALESCE(
                        NULLIF(trim(completed_at, char(32, 9, 10, 13)), ''),
                        trim(updated_at, char(32, 9, 10, 13))
                      ),
                      'subsec'
                    ) DESC,
                    unixepoch(trim(updated_at, char(32, 9, 10, 13)), 'subsec') DESC,
                    unixepoch(trim(created_at, char(32, 9, 10, 13)), 'subsec') DESC,
                    id ASC
                ) AS rn
           FROM matter_delegations
          WHERE status IN ('completed', 'cancelled')
       )
       SELECT d.id,
              d.matter_id,
              d.supervisor_session_id,
              d.child_session_id,
              substr(d.goal, 1, ${COMPACT_TERMINAL_GOAL_CHARS + 1}) AS goal,
              d.status,
              d.dispatch_mode,
              d.auto_rounds,
              d.max_auto_rounds,
              d.escalation_revision,
              d.input_rev,
              d.pending_callback,
              d.worktree_path,
              d.worktree_branch,
              d.worktree_repo_root,
              d.worktree_managed,
              d.created_at,
              d.updated_at,
              d.completed_at
         FROM ranked
         JOIN matter_delegations d ON d.id = ranked.id
        WHERE ranked.rn = 1
        ORDER BY d.updated_at DESC, d.created_at ASC, d.id ASC`,
    )
    .all() as unknown as CompactTerminalDelegationRow[];

  const result: MatterDelegation[] = [...openDelegations, ...worktreeTerminalById.values()];
  for (const row of bestRows) {
    if (worktreeTerminalById.has(row.id)) continue;
    result.push(mapCompactTerminalDelegation(row));
  }
  return result;
}

/**
 * SQL-level compact delegation projection for PostgreSQL (`?compact=1`), symmetric with
 * {@link loadCompactDelegationsSqlite}.
 */
export async function loadCompactDelegationsPostgres(
  db: PluginSqlExecutor,
  tables: { delegations: string; isoEpochMsFn: string },
): Promise<MatterDelegation[]> {
  const openRes = await db.query<DelegationRow>(
    `SELECT * FROM ${tables.delegations}
      WHERE status NOT IN ('completed', 'cancelled')
      ORDER BY updated_at DESC, created_at ASC`,
  );
  const openDelegations = openRes.rows.map(mapDelegation);

  const worktreeRes = await db.query<CompactTerminalDelegationRow>(
    `SELECT ${COMPACT_TERMINAL_COLUMNS}
       FROM ${tables.delegations}
      WHERE status IN ('completed', 'cancelled') AND worktree_managed = TRUE
      ORDER BY updated_at DESC, created_at ASC`,
  );
  const worktreeTerminalById = new Map<string, MatterDelegation>();
  for (const row of worktreeRes.rows) {
    const mapped = mapCompactTerminalDelegation(row);
    worktreeTerminalById.set(mapped.id, mapped);
  }

  const bestRes = await db.query<CompactTerminalDelegationRow>(
    `SELECT * FROM (
       SELECT DISTINCT ON (matter_id, supervisor_session_id, child_session_id)
              ${COMPACT_TERMINAL_COLUMNS}
         FROM ${tables.delegations}
        WHERE status IN ('completed', 'cancelled')
        ORDER BY
          matter_id,
          supervisor_session_id,
          child_session_id,
          ${tables.isoEpochMsFn}(COALESCE(NULLIF(btrim(completed_at, E' \\t\\r\\n'), ''), btrim(updated_at, E' \\t\\r\\n'))) DESC NULLS LAST,
          ${tables.isoEpochMsFn}(btrim(updated_at, E' \\t\\r\\n')) DESC NULLS LAST,
          ${tables.isoEpochMsFn}(btrim(created_at, E' \\t\\r\\n')) DESC NULLS LAST,
          id ASC
     ) AS best
     ORDER BY updated_at DESC, created_at ASC, id ASC`,
  );

  const result: MatterDelegation[] = [...openDelegations, ...worktreeTerminalById.values()];
  for (const row of bestRes.rows) {
    if (worktreeTerminalById.has(row.id)) continue;
    result.push(mapCompactTerminalDelegation(row));
  }
  return result;
}
