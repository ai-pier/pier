import type { DatabaseSync } from 'node:sqlite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  delegationStatuses,
  matterSessionRoles,
  matterStatuses,
  type DelegationStatus,
  type MatterSessionRole,
  type MatterStatus,
} from './model.ts';

const TOPOLOGY_TEXT_SQL_LIMIT = 512;

export interface TopologyMatterSummary {
  id: string;
  title: string;
  parentId: string | null;
  status: MatterStatus;
  summary: string;
  ownerId?: string;
  scopeKey?: string;
}

export interface TopologyBindingSummary {
  matterId: string;
  sessionId: string;
  role: MatterSessionRole;
  focused?: boolean;
}

export interface TopologyDelegationSummary {
  matterId: string;
  childSessionId: string;
  supervisorSessionId: string;
  status: DelegationStatus;
  goal: string;
  updatedAt: string;
}

export interface MatterTopologySnapshot {
  matters: TopologyMatterSummary[];
  bindings: TopologyBindingSummary[];
  delegations: TopologyDelegationSummary[];
}

type TopologyMatterRow = {
  id: string;
  parent_id: string | null;
  title: string;
  summary: string;
  status: string;
  owner_id: string | null;
  scope_key: string | null;
};

type TopologyBindingRow = {
  matter_id: string;
  session_id: string;
  role: string;
  focused: boolean | number;
};

type TopologyDelegationRow = {
  matter_id: string;
  child_session_id: string;
  supervisor_session_id: string;
  status: string;
  goal: string;
  updated_at: string;
};

function normalizeMatterStatus(raw: string): MatterStatus {
  return matterStatuses.includes(raw as MatterStatus) ? (raw as MatterStatus) : 'active';
}

function normalizeSessionRole(raw: string): MatterSessionRole {
  return matterSessionRoles.includes(raw as MatterSessionRole)
    ? (raw as MatterSessionRole)
    : 'member';
}

function normalizeDelegationStatus(raw: string): DelegationStatus {
  return delegationStatuses.includes(raw as DelegationStatus)
    ? (raw as DelegationStatus)
    : 'completed';
}

function mapTopologyMatter(row: TopologyMatterRow): TopologyMatterSummary {
  return {
    id: row.id,
    title: row.title,
    parentId: row.parent_id,
    status: normalizeMatterStatus(row.status),
    summary: row.summary ?? '',
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    ...(row.scope_key ? { scopeKey: row.scope_key } : {}),
  };
}

function mapTopologyBinding(row: TopologyBindingRow): TopologyBindingSummary {
  const focused = typeof row.focused === 'boolean' ? row.focused : Number(row.focused) !== 0;
  return {
    matterId: row.matter_id,
    sessionId: row.session_id,
    role: normalizeSessionRole(row.role),
    focused,
  };
}

function mapTopologyDelegation(row: TopologyDelegationRow): TopologyDelegationSummary {
  return {
    matterId: row.matter_id,
    childSessionId: row.child_session_id,
    supervisorSessionId: row.supervisor_session_id,
    status: normalizeDelegationStatus(row.status),
    goal: row.goal ?? '',
    updatedAt: row.updated_at,
  };
}

function buildDelegationsQuery(mattersTable: string, delegationsTable: string): string {
  return `
    SELECT matter_id, child_session_id, supervisor_session_id, status, goal, updated_at
    FROM (
      SELECT
        d.matter_id,
        d.child_session_id,
        d.supervisor_session_id,
        d.status,
        substr(d.goal, 1, ${TOPOLOGY_TEXT_SQL_LIMIT}) AS goal,
        d.updated_at,
        ROW_NUMBER() OVER (
          PARTITION BY d.matter_id, d.child_session_id
          ORDER BY
            CASE
              WHEN d.status IN ('active', 'reviewing', 'waiting-approval', 'needs-human', 'paused-by-human') THEN 0
              ELSE 1
            END ASC,
            d.updated_at DESC,
            d.id DESC
        ) AS rn
      FROM ${delegationsTable} d
      INNER JOIN ${mattersTable} m ON m.id = d.matter_id AND m.status != 'archived'
      WHERE d.status != 'cancelled'
    ) ranked
    WHERE rn = 1
  `;
}

/**
 * Lightweight SQLite projection for session topology computation.
 * Reads only active matters, focused bindings, and per-(matter, child) primary delegations
 * without scanning memories, session digests/notes, receipts, done_when, or cancelled history.
 */
export function readTopologySnapshotSqlite(db: DatabaseSync): MatterTopologySnapshot {
  const matterRows = db
    .prepare(
      `SELECT id, parent_id, title, substr(summary, 1, ${TOPOLOGY_TEXT_SQL_LIMIT}) AS summary, status, owner_id, scope_key
         FROM matters
        WHERE status != 'archived'`,
    )
    .all() as unknown as TopologyMatterRow[];

  const bindingRows = db
    .prepare(
      `SELECT matter_id, session_id, role, focused
         FROM matter_sessions
        WHERE focused != 0
        ORDER BY updated_at DESC`,
    )
    .all() as unknown as TopologyBindingRow[];

  const delegationRows = db
    .prepare(buildDelegationsQuery('matters', 'matter_delegations'))
    .all() as unknown as TopologyDelegationRow[];

  return {
    matters: matterRows.map(mapTopologyMatter),
    bindings: bindingRows.map(mapTopologyBinding),
    delegations: delegationRows.map(mapTopologyDelegation),
  };
}

/**
 * Lightweight PostgreSQL projection symmetric with {@link readTopologySnapshotSqlite}.
 * Executes inside a read-only REPEATABLE READ transaction for point-in-time consistency.
 */
export async function readTopologySnapshotPostgres(
  db: PluginPostgresDatabaseContext,
  tables: { matters: string; sessions: string; delegations: string },
): Promise<MatterTopologySnapshot> {
  return db.transaction(async (tx: PluginSqlExecutor) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const mattersRes = await tx.query<TopologyMatterRow>(
      `SELECT id, parent_id, title, substr(summary, 1, ${TOPOLOGY_TEXT_SQL_LIMIT}) AS summary, status, owner_id, scope_key
         FROM ${tables.matters}
        WHERE status != 'archived'`,
    );
    const bindingsRes = await tx.query<TopologyBindingRow>(
      `SELECT matter_id, session_id, role, focused
         FROM ${tables.sessions}
        WHERE focused IS TRUE
        ORDER BY updated_at DESC`,
    );
    const delegationsRes = await tx.query<TopologyDelegationRow>(
      buildDelegationsQuery(tables.matters, tables.delegations),
    );

    return {
      matters: mattersRes.rows.map(mapTopologyMatter),
      bindings: bindingsRes.rows.map(mapTopologyBinding),
      delegations: delegationsRes.rows.map(mapTopologyDelegation),
    };
  });
}
