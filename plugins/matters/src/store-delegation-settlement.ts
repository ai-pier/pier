import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import { parseValidMatterTimestampMs, pickPreferredDelegation } from './delegation-precedence.ts';
import {
  matterLimits,
  type Matter,
  type MatterDelegation,
  type MatterSessionBinding,
} from './model.ts';
import { mapBinding, mapDelegation, mapMatter } from './store-logic.ts';
import type {
  BindingRow,
  DelegationRow,
  MatterRow,
  SessionSettlementInputs,
} from './store-types.ts';

export const UNASSIGN_CANCEL_DEFAULT_SUMMARY = '会话已移出事项，自动取消未完结托管单。';

const SQLITE_IN_CHUNK_SIZE = 400;
// Top-K window fetched via partial terminal index to absorb cross-timezone offset ordering
// differences (at most +/-26h) without ever scanning thousands of historical rows.
const TERMINAL_CANDIDATE_WINDOW = 25;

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

function uniqueNonEmptyIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function chunkIds(ids: readonly string[], size = SQLITE_IN_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

function hasValidTerminalTimestamp(d: MatterDelegation): boolean {
  return Number.isFinite(parseValidMatterTimestampMs(d.completedAt || d.updatedAt));
}

function pickBestTerminal(candidates: readonly MatterDelegation[]): MatterDelegation | undefined {
  let best: MatterDelegation | undefined;
  for (const candidate of candidates) {
    best = pickPreferredDelegation(best, candidate);
  }
  return best;
}

/**
 * Targeted O(k log H) SQLite lookup for attention failure-suppression filtering:
 * - Short-circuits with 0 SQL when `sessionIds` is empty.
 * - Filters to focused non-coordinator bindings (`role != 'coordinator'`), since coordinators
 *   are never suppressed.
 * - Uses partial open index (`LIMIT 1`) to detect any live delegation in O(log H).
 * - Skips terminal delegation queries completely when `workState` is already `done`/`archived`.
 * - For `workState = 'active'` members with no open delegations, fetches only a bounded top-K
 *   slice via the partial terminal index and reduces with {@link pickPreferredDelegation}.
 */
export function loadSettlementInputsSqlite(
  db: DatabaseSync,
  sessionIds: readonly string[],
): SessionSettlementInputs {
  const uniqueSessionIds = uniqueNonEmptyIds(sessionIds);
  if (uniqueSessionIds.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const bindings: MatterSessionBinding[] = [];
  for (const batch of chunkIds(uniqueSessionIds)) {
    const placeholders = batch.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT * FROM matter_sessions
          WHERE focused = 1 AND role != 'coordinator' AND session_id IN (${placeholders})`,
      )
      .all(...batch) as unknown as BindingRow[];
    for (const row of rows) bindings.push(mapBinding(row));
  }
  if (bindings.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const matterIds = uniqueNonEmptyIds(bindings.map((b) => b.matterId));
  const matters: Matter[] = [];
  for (const batch of chunkIds(matterIds)) {
    const placeholders = batch.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT * FROM matters WHERE status = 'active' AND id IN (${placeholders})`)
      .all(...batch) as unknown as MatterRow[];
    for (const row of rows) matters.push(mapMatter(row));
  }
  if (matters.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const activeMatterIdSet = new Set(matters.map((m) => m.id));
  const activeBindings = bindings.filter((b) => activeMatterIdSet.has(b.matterId));
  if (activeBindings.length === 0) {
    return { matters, bindings: [], delegations: [] };
  }

  const openStmt = db.prepare(
    `SELECT * FROM matter_delegations
      WHERE matter_id = ? AND child_session_id = ?
        AND status NOT IN ('completed', 'cancelled')
      LIMIT 1`,
  );
  const terminalStmt = db.prepare(
    `SELECT * FROM matter_delegations
      WHERE matter_id = ? AND child_session_id = ?
        AND status IN ('completed', 'cancelled')
      ORDER BY COALESCE(NULLIF(completed_at, ''), updated_at) DESC,
               updated_at DESC,
               created_at DESC,
               id ASC
      LIMIT ?`,
  );
  const isoFallbackStmt = db.prepare(
    `SELECT * FROM matter_delegations
      WHERE matter_id = ? AND child_session_id = ?
        AND status IN ('completed', 'cancelled')
        AND COALESCE(NULLIF(completed_at, ''), updated_at) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
      ORDER BY COALESCE(NULLIF(completed_at, ''), updated_at) DESC,
               updated_at DESC,
               created_at DESC,
               id ASC
      LIMIT ?`,
  );

  const delegations: MatterDelegation[] = [];
  for (const binding of activeBindings) {
    const openRow = openStmt.get(binding.matterId, binding.sessionId) as unknown as
      | DelegationRow
      | undefined;
    if (openRow) {
      delegations.push(mapDelegation(openRow));
      continue;
    }
    if (binding.workState === 'done' || binding.workState === 'archived') {
      continue;
    }
    const termRows = terminalStmt.all(
      binding.matterId,
      binding.sessionId,
      TERMINAL_CANDIDATE_WINDOW,
    ) as unknown as DelegationRow[];
    if (termRows.length === 0) continue;
    const mapped = termRows.map(mapDelegation);
    let best = pickBestTerminal(mapped);
    if (
      termRows.length === TERMINAL_CANDIDATE_WINDOW &&
      (!best || !hasValidTerminalTimestamp(best))
    ) {
      const isoRows = isoFallbackStmt.all(
        binding.matterId,
        binding.sessionId,
        TERMINAL_CANDIDATE_WINDOW,
      ) as unknown as DelegationRow[];
      for (const row of isoRows) {
        best = pickPreferredDelegation(best, mapDelegation(row));
      }
    }
    if (best) delegations.push(best);
  }

  return { matters, bindings: activeBindings, delegations };
}

/**
 * Targeted O(k log H) Postgres lookup symmetric with {@link loadSettlementInputsSqlite}.
 */
export async function loadSettlementInputsPostgres(
  db: PluginSqlExecutor,
  tables: { matters: string; sessions: string; delegations: string },
  sessionIds: readonly string[],
): Promise<SessionSettlementInputs> {
  const uniqueSessionIds = uniqueNonEmptyIds(sessionIds);
  if (uniqueSessionIds.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const bindingRes = await db.query<BindingRow>(
    `SELECT * FROM ${tables.sessions}
      WHERE focused AND role <> 'coordinator' AND session_id = ANY($1::text[])`,
    [uniqueSessionIds],
  );
  const bindings = bindingRes.rows.map(mapBinding);
  if (bindings.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const matterIds = uniqueNonEmptyIds(bindings.map((b) => b.matterId));
  const matterRes = await db.query<MatterRow>(
    `SELECT * FROM ${tables.matters} WHERE status = 'active' AND id = ANY($1::text[])`,
    [matterIds],
  );
  const matters = matterRes.rows.map(mapMatter);
  if (matters.length === 0) {
    return { matters: [], bindings: [], delegations: [] };
  }

  const activeMatterIdSet = new Set(matters.map((m) => m.id));
  const activeBindings = bindings.filter((b) => activeMatterIdSet.has(b.matterId));
  if (activeBindings.length === 0) {
    return { matters, bindings: [], delegations: [] };
  }

  const delegations: MatterDelegation[] = [];
  for (const binding of activeBindings) {
    const openRes = await db.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
        WHERE matter_id = $1 AND child_session_id = $2
          AND status NOT IN ('completed', 'cancelled')
        LIMIT 1`,
      [binding.matterId, binding.sessionId],
    );
    if (openRes.rows[0]) {
      delegations.push(mapDelegation(openRes.rows[0]));
      continue;
    }
    if (binding.workState === 'done' || binding.workState === 'archived') {
      continue;
    }
    const termRes = await db.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
        WHERE matter_id = $1 AND child_session_id = $2
          AND status IN ('completed', 'cancelled')
        ORDER BY COALESCE(NULLIF(completed_at, ''), updated_at) DESC,
                 updated_at DESC,
                 created_at DESC,
                 id ASC
        LIMIT $3`,
      [binding.matterId, binding.sessionId, TERMINAL_CANDIDATE_WINDOW],
    );
    if (termRes.rows.length === 0) continue;
    let best = pickBestTerminal(termRes.rows.map(mapDelegation));
    if (
      termRes.rows.length === TERMINAL_CANDIDATE_WINDOW &&
      (!best || !hasValidTerminalTimestamp(best))
    ) {
      const isoRes = await db.query<DelegationRow>(
        `SELECT * FROM ${tables.delegations}
          WHERE matter_id = $1 AND child_session_id = $2
            AND status IN ('completed', 'cancelled')
            AND COALESCE(NULLIF(completed_at, ''), updated_at) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
          ORDER BY COALESCE(NULLIF(completed_at, ''), updated_at) DESC,
                   updated_at DESC,
                   created_at DESC,
                   id ASC
          LIMIT $3`,
        [binding.matterId, binding.sessionId, TERMINAL_CANDIDATE_WINDOW],
      );
      for (const row of isoRes.rows) {
        best = pickPreferredDelegation(best, mapDelegation(row));
      }
    }
    if (best) delegations.push(best);
  }

  return { matters, bindings: activeBindings, delegations };
}
