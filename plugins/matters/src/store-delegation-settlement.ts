import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import { matterLimits } from './model.ts';

export const UNASSIGN_CANCEL_DEFAULT_SUMMARY = '会话已移出事项，自动取消未完结托管单。';

export interface DelegationChildSettlementInput {
  matterId: string;
  childSessionId: string;
  summary?: string | null;
  now: string;
}

interface SessionRoleStateRow {
  role: string;
  work_state: string;
}

function normalizeSettlementDigest(summary?: string | null): string | undefined {
  const trimmed = summary?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, matterLimits.sessionDigestChars);
}

/**
 * Atomically settles a child member binding inside an active SQLite transaction when one of its
 * delegations transitions into a terminal state (`completed` or `cancelled`).
 *
 * Strictly scoped to `(childSessionId, matterId)` so rebinding to another matter or multi-matter
 * bindings (`preserveFocus: true`) never corrupt unrelated matters or trigger `ambiguous_binding`.
 * Never marks a `coordinator` binding as `done` and never downgrades an already `archived` binding.
 */
export function settleDelegationChildInSqliteTx(
  db: DatabaseSync,
  { matterId, childSessionId, summary, now }: DelegationChildSettlementInput,
): void {
  const binding = db
    .prepare('SELECT role, work_state FROM matter_sessions WHERE session_id = ? AND matter_id = ?')
    .get(childSessionId, matterId) as SessionRoleStateRow | undefined;
  if (!binding) return;

  const hasOpen = Boolean(
    db
      .prepare(
        `SELECT 1 FROM matter_delegations
          WHERE matter_id = ? AND child_session_id = ?
            AND status NOT IN ('completed', 'cancelled')
          LIMIT 1`,
      )
      .get(matterId, childSessionId),
  );

  const nextWorkState =
    binding.role === 'member' && !hasOpen && binding.work_state !== 'archived'
      ? 'done'
      : binding.work_state;
  const digest = normalizeSettlementDigest(summary);
  if (nextWorkState === binding.work_state && digest === undefined) return;

  db.prepare(
    `UPDATE matter_sessions
        SET work_state = ?,
            last_digest = COALESCE(?, last_digest),
            updated_at = ?
      WHERE session_id = ? AND matter_id = ?`,
  ).run(nextWorkState, digest ?? null, now, childSessionId, matterId);
}

/**
 * Postgres counterpart to {@link settleDelegationChildInSqliteTx}; must run inside the same
 * `db.transaction` that updated `matter_delegations` so cancellation and member settlement commit
 * or roll back atomically.
 */
export async function settleDelegationChildInPostgresTx(
  tx: PluginSqlExecutor,
  tables: { sessions: string; delegations: string },
  { matterId, childSessionId, summary, now }: DelegationChildSettlementInput,
): Promise<void> {
  const bindingRes = await tx.query<Record<string, unknown>>(
    `SELECT role, work_state FROM ${tables.sessions}
      WHERE session_id = $1 AND matter_id = $2
      FOR UPDATE`,
    [childSessionId, matterId],
  );
  const rawRow = bindingRes.rows[0];
  if (!rawRow || typeof rawRow.role !== 'string' || typeof rawRow.work_state !== 'string') return;
  const row: SessionRoleStateRow = { role: rawRow.role, work_state: rawRow.work_state };

  const openRes = await tx.query(
    `SELECT 1 FROM ${tables.delegations}
      WHERE matter_id = $1 AND child_session_id = $2
        AND status NOT IN ('completed', 'cancelled')
      LIMIT 1`,
    [matterId, childSessionId],
  );
  const hasOpen = openRes.rows.length > 0;

  const nextWorkState =
    row.role === 'member' && !hasOpen && row.work_state !== 'archived' ? 'done' : row.work_state;
  const digest = normalizeSettlementDigest(summary);
  if (nextWorkState === row.work_state && digest === undefined) return;

  await tx.query(
    `UPDATE ${tables.sessions}
        SET work_state = $1,
            last_digest = COALESCE($2, last_digest),
            updated_at = $3
      WHERE session_id = $4 AND matter_id = $5`,
    [nextWorkState, digest ?? null, now, childSessionId, matterId],
  );
}
