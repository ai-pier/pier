import { manualOverrideSQL, sqliteTables } from './store-intake.ts';
import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { callback } from './callback-state.ts';
import type { MatterContextMode, MatterDelegation } from './model.ts';
import { cleanRequired, mapDelegation, mapMatter } from './store-logic.ts';
import type { BindingRow, DelegationRow, MatterRow } from './store-types.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';

const SELF_LOOP_CLOSURE_SUMMARY = '该会话已接任事项主控，原下级托管单自动收口。';

function encodePreservingChildOnly(d: MatterDelegation): string | null {
  const child = callback(d).child;
  return child ? JSON.stringify({ child }) : null;
}

function blockingSupervisorOf(d: MatterDelegation): string | undefined {
  const phase = callback(d).delivery?.phase;
  return phase === 'sending' || phase === 'unconfirmed' ? d.supervisorSessionId : undefined;
}

function assertNoHandoverCycles(
  toSessionId: string,
  transferRows: readonly MatterDelegation[],
  allOpenDelegations: readonly MatterDelegation[],
): void {
  if (transferRows.length === 0) return;
  const transferIds = new Set(transferRows.map((d) => d.id));
  const childrenBySupervisor = new Map<string, string[]>();
  for (const d of allOpenDelegations) {
    if (d.childSessionId === toSessionId && transferIds.has(d.id)) continue;
    const supervisor = transferIds.has(d.id) ? toSessionId : d.supervisorSessionId;
    const list = childrenBySupervisor.get(supervisor) ?? [];
    list.push(d.childSessionId);
    childrenBySupervisor.set(supervisor, list);
  }
  const visited = new Set<string>();
  const queue = transferRows.map((d) => d.childSessionId);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === toSessionId) {
      throw new PierError(
        'delegation_cycle',
        '交接后将形成循环托管关系（目标主控位于待接管托管链的下级）。',
        409,
      );
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const next = childrenBySupervisor.get(current);
    if (next) queue.push(...next);
  }
}

function nextPendingCallbackOnTransfer(d: MatterDelegation, autoWakeSupervisors: boolean): boolean {
  if (d.status === 'reviewing') {
    return autoWakeSupervisors ? true : d.pendingCallback;
  }
  if (d.status === 'waiting-approval') {
    return d.pendingCallback;
  }
  return false;
}

function validateHandoverInputs(input: StoreHandoverCoordinatorInput): {
  toSessionId: string;
  fromSessionId?: string;
  targetContextMode: MatterContextMode;
} {
  const toSessionId = cleanRequired(input.toSessionId, '目标主控会话 ID', 200);
  const fromSessionId =
    input.fromSessionId !== undefined
      ? cleanRequired(input.fromSessionId, '原主控会话 ID', 200)
      : undefined;
  if (fromSessionId && fromSessionId === toSessionId) {
    throw new PierError('invalid_request', '目标主控会话不能与原主控会话相同。', 400);
  }
  const targetContextMode: MatterContextMode = input.contextMode ?? 'collaborate';
  return { toSessionId, fromSessionId, targetContextMode };
}

export function handoverCoordinatorSqlite(
  db: DatabaseSync,
  matterId: string,
  input: StoreHandoverCoordinatorInput,
): StoreHandoverCoordinatorResult {
  const { toSessionId, fromSessionId, targetContextMode } = validateHandoverInputs(input);
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const matterRow = db.prepare('SELECT * FROM matters WHERE id = ?').get(matterId) as
      | MatterRow
      | undefined;
    if (!matterRow) {
      throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    }
    const matter = mapMatter(matterRow);
    if (matter.status === 'archived') {
      throw new PierError('matter_archived', '已归档事项不能执行主控交接。', 409);
    }

    const toRow = db
      .prepare('SELECT * FROM matter_sessions WHERE session_id = ?')
      .get(toSessionId) as unknown as BindingRow | undefined;
    if (toRow && toRow.matter_id === matterId && toRow.work_state === 'archived') {
      throw new PierError('invalid_handover_target', '目标会话已归档，无法接任事项主控。', 409);
    }

    const existingCoords = db
      .prepare(
        `SELECT * FROM matter_sessions
         WHERE matter_id = ? AND role = 'coordinator'
         ORDER BY session_id ASC`,
      )
      .all(matterId) as unknown as BindingRow[];

    let demotedRows: BindingRow[];
    if (fromSessionId) {
      const fromRow = existingCoords.find((row) => row.session_id === fromSessionId);
      if (!fromRow) {
        throw new PierError(
          'invalid_from_coordinator',
          '指定的原主控会话当前不是该事项的主控会话。',
          409,
        );
      }
      demotedRows = [fromRow];
    } else {
      demotedRows = existingCoords.filter((row) => row.session_id !== toSessionId);
    }
    const demotedCoordinatorIds = demotedRows.map((row) => row.session_id);

    const openMatterRows = db
      .prepare(
        `SELECT * FROM matter_delegations
         WHERE matter_id = ? AND status NOT IN ('completed', 'cancelled')
         ORDER BY created_at ASC, id ASC`,
      )
      .all(matterId) as unknown as DelegationRow[];
    const allOpenDelegations = openMatterRows.map(mapDelegation);

    const demotedSet = new Set(demotedCoordinatorIds);
    const affectedPairs = openMatterRows
      .map((row, idx) => ({ row, delegation: allOpenDelegations[idx] }))
      .filter(({ delegation }) => demotedSet.has(delegation.supervisorSessionId));

    for (const { row } of affectedPairs) {
      if (row.escalation_claim_request_id) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '该事项存在正在拍板处理中的升级托管单，请稍后再交接主控。',
          409,
        );
      }
    }

    const selfLoopPairs = affectedPairs.filter(
      ({ delegation }) => delegation.childSessionId === toSessionId,
    );
    const transferPairs = affectedPairs.filter(
      ({ delegation }) => delegation.childSessionId !== toSessionId,
    );

    assertNoHandoverCycles(
      toSessionId,
      transferPairs.map((p) => p.delegation),
      allOpenDelegations,
    );

    const alreadySole =
      !fromSessionId &&
      demotedCoordinatorIds.length === 0 &&
      transferPairs.length === 0 &&
      selfLoopPairs.length === 0 &&
      Boolean(
        toRow &&
        toRow.matter_id === matterId &&
        toRow.role === 'coordinator' &&
        toRow.context_mode === targetContextMode &&
        toRow.work_state === 'active',
      );
    if (alreadySole) {
      db.exec('COMMIT');
      return {
        matterId,
        toSessionId,
        demotedCoordinatorIds: [],
        transferredDelegations: [],
        alreadySoleCoordinator: true,
        releasedSupervisors: [],
      };
    }

    const expectedSig = `${matterId}:coordinator`;
    const keepIntro =
      Boolean(toRow && toRow.matter_id === matterId) &&
      targetContextMode === 'collaborate' &&
      toRow?.introduced_signature === expectedSig;
    const introSig = keepIntro ? (toRow?.introduced_signature ?? null) : null;
    const introReq = keepIntro ? (toRow?.introduced_request_id ?? null) : null;

    if (toRow && toRow.matter_id === matterId) {
      db.prepare(
        `UPDATE matter_sessions
         SET role = 'coordinator',
             context_mode = ?,
             work_state = 'active',
             introduced_signature = ?,
             introduced_request_id = ?,
             handed_over_to = NULL,
             updated_at = ?
         WHERE session_id = ?`,
      ).run(targetContextMode, introSig, introReq, now, toSessionId);
    } else {
      db.prepare(
        `INSERT INTO matter_sessions(
           session_id, matter_id, role, context_mode, work_state,
           introduced_signature, introduced_request_id, handed_over_to, joined_at, updated_at
         ) VALUES(?, ?, 'coordinator', ?, 'active', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           matter_id = excluded.matter_id,
           role = 'coordinator',
           context_mode = excluded.context_mode,
           work_state = 'active',
           introduced_signature = NULL,
           introduced_request_id = NULL,
           handed_over_to = NULL,
           joined_at = excluded.joined_at,
           updated_at = excluded.updated_at`,
      ).run(toSessionId, matterId, targetContextMode, now, now);
    }

    const demoteStmt = db.prepare(
      `UPDATE matter_sessions
       SET role = 'member',
           work_state = 'done',
           context_mode = 'organize',
           introduced_signature = NULL,
           introduced_request_id = NULL,
           handed_over_to = ?,
           updated_at = ?
       WHERE session_id = ? AND matter_id = ?`,
    );
    for (const oldId of demotedCoordinatorIds) {
      demoteStmt.run(toSessionId, now, oldId, matterId);
    }

    const releasedSet = new Set<string>();

    const closeSelfLoopStmt = db.prepare(
      `UPDATE matter_delegations
       SET status = 'completed',
           pending_callback = 0,
           pending_since = NULL,
           callback_revision = ?,
           callback_json = ?,
           last_summary = COALESCE(last_summary, ?),
           updated_at = ?,
           completed_at = COALESCE(completed_at, ?)
       WHERE id = ?`,
    );
    for (const { delegation } of selfLoopPairs) {
      const blocked = blockingSupervisorOf(delegation);
      if (blocked) releasedSet.add(blocked);
      closeSelfLoopStmt.run(
        callback(delegation).revision + 1,
        encodePreservingChildOnly(delegation),
        SELF_LOOP_CLOSURE_SUMMARY,
        now,
        now,
        delegation.id,
      );
    }

    const transferStmt = db.prepare(
      `UPDATE matter_delegations
       SET supervisor_session_id = ?,
           pending_callback = ?,
           pending_since = ?,
           callback_revision = ?,
           callback_json = ?,
           updated_at = ?
       WHERE id = ?
       RETURNING *`,
    );
    const transferredDelegations: MatterDelegation[] = [];
    for (const { delegation } of transferPairs) {
      const blocked = blockingSupervisorOf(delegation);
      if (blocked) releasedSet.add(blocked);
      const nextPending = nextPendingCallbackOnTransfer(
        delegation,
        matter.policy.autoWakeSupervisors,
      );
      const nextPendingSince = nextPending
        ? delegation.pendingCallback
          ? (delegation.pendingSince ?? now)
          : now
        : null;
      const updatedRow = transferStmt.get(
        toSessionId,
        nextPending ? 1 : 0,
        nextPendingSince,
        callback(delegation).revision + 1,
        encodePreservingChildOnly(delegation),
        now,
        delegation.id,
      ) as unknown as DelegationRow;
      transferredDelegations.push(mapDelegation(updatedRow));
    }

    const override = db.prepare(manualOverrideSQL(sqliteTables.intakes));
    for (const id of [toSessionId, ...demotedCoordinatorIds]) override.run({ $1: id });
    db.prepare('UPDATE matters SET updated_at = ? WHERE id = ?').run(now, matterId);
    db.exec('COMMIT');

    return {
      matterId,
      toSessionId,
      demotedCoordinatorIds,
      transferredDelegations,
      alreadySoleCoordinator: false,
      releasedSupervisors: [...releasedSet],
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function handoverCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  input: StoreHandoverCoordinatorInput,
): Promise<StoreHandoverCoordinatorResult> {
  const { toSessionId, fromSessionId, targetContextMode } = validateHandoverInputs(input);
  const now = new Date().toISOString();

  return db.transaction(async (tx) => {
    const matterRes = await tx.query<MatterRow>(
      `SELECT * FROM ${tables.matters} WHERE id = $1 FOR UPDATE`,
      [matterId],
    );
    const matterRow = matterRes.rows[0];
    if (!matterRow) {
      throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    }
    const matter = mapMatter(matterRow);
    if (matter.status === 'archived') {
      throw new PierError('matter_archived', '已归档事项不能执行主控交接。', 409);
    }

    const toRes = await tx.query<BindingRow>(
      `SELECT * FROM ${tables.sessions} WHERE session_id = $1 FOR UPDATE`,
      [toSessionId],
    );
    const toRow = toRes.rows[0];
    if (toRow && toRow.matter_id === matterId && toRow.work_state === 'archived') {
      throw new PierError('invalid_handover_target', '目标会话已归档，无法接任事项主控。', 409);
    }

    const coordsRes = await tx.query<BindingRow>(
      `SELECT * FROM ${tables.sessions}
       WHERE matter_id = $1 AND role = 'coordinator'
       ORDER BY session_id ASC
       FOR UPDATE`,
      [matterId],
    );
    const existingCoords = coordsRes.rows;

    let demotedRows: readonly BindingRow[];
    if (fromSessionId) {
      const fromRow = existingCoords.find((row) => row.session_id === fromSessionId);
      if (!fromRow) {
        throw new PierError(
          'invalid_from_coordinator',
          '指定的原主控会话当前不是该事项的主控会话。',
          409,
        );
      }
      demotedRows = [fromRow];
    } else {
      demotedRows = existingCoords.filter((row) => row.session_id !== toSessionId);
    }
    const demotedCoordinatorIds = demotedRows.map((row) => row.session_id);

    const openRes = await tx.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
       WHERE matter_id = $1 AND status NOT IN ('completed', 'cancelled')
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [matterId],
    );
    const openMatterRows = openRes.rows;
    const allOpenDelegations = openMatterRows.map(mapDelegation);

    const demotedSet = new Set(demotedCoordinatorIds);
    const affectedPairs = openMatterRows
      .map((row, idx) => ({ row, delegation: allOpenDelegations[idx] }))
      .filter(({ delegation }) => demotedSet.has(delegation.supervisorSessionId));

    for (const { row } of affectedPairs) {
      if (row.escalation_claim_request_id) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '该事项存在正在拍板处理中的升级托管单，请稍后再交接主控。',
          409,
        );
      }
    }

    const selfLoopPairs = affectedPairs.filter(
      ({ delegation }) => delegation.childSessionId === toSessionId,
    );
    const transferPairs = affectedPairs.filter(
      ({ delegation }) => delegation.childSessionId !== toSessionId,
    );

    assertNoHandoverCycles(
      toSessionId,
      transferPairs.map((p) => p.delegation),
      allOpenDelegations,
    );

    const alreadySole =
      !fromSessionId &&
      demotedCoordinatorIds.length === 0 &&
      transferPairs.length === 0 &&
      selfLoopPairs.length === 0 &&
      Boolean(
        toRow &&
        toRow.matter_id === matterId &&
        toRow.role === 'coordinator' &&
        toRow.context_mode === targetContextMode &&
        toRow.work_state === 'active',
      );
    if (alreadySole) {
      return {
        matterId,
        toSessionId,
        demotedCoordinatorIds: [],
        transferredDelegations: [],
        alreadySoleCoordinator: true,
        releasedSupervisors: [],
      };
    }

    const expectedSig = `${matterId}:coordinator`;
    const keepIntro =
      Boolean(toRow && toRow.matter_id === matterId) &&
      targetContextMode === 'collaborate' &&
      toRow?.introduced_signature === expectedSig;
    const introSig = keepIntro ? (toRow?.introduced_signature ?? null) : null;
    const introReq = keepIntro ? (toRow?.introduced_request_id ?? null) : null;

    if (toRow && toRow.matter_id === matterId) {
      await tx.query(
        `UPDATE ${tables.sessions}
            SET role = 'coordinator',
                context_mode = $1,
                work_state = 'active',
                introduced_signature = $2,
                introduced_request_id = $3,
                handed_over_to = NULL,
                updated_at = $4
          WHERE session_id = $5`,
        [targetContextMode, introSig, introReq, now, toSessionId],
      );
    } else {
      await tx.query(
        `INSERT INTO ${tables.sessions} (
           session_id, matter_id, role, context_mode, work_state,
           introduced_signature, introduced_request_id, handed_over_to, joined_at, updated_at
         ) VALUES ($1, $2, 'coordinator', $3, 'active', NULL, NULL, NULL, $4, $5)
         ON CONFLICT (session_id) DO UPDATE SET
           matter_id = EXCLUDED.matter_id,
           role = 'coordinator',
           context_mode = EXCLUDED.context_mode,
           work_state = 'active',
           introduced_signature = NULL,
           introduced_request_id = NULL,
           handed_over_to = NULL,
           joined_at = EXCLUDED.joined_at,
           updated_at = EXCLUDED.updated_at`,
        [toSessionId, matterId, targetContextMode, now, now],
      );
    }

    for (const oldId of demotedCoordinatorIds) {
      await tx.query(
        `UPDATE ${tables.sessions}
            SET role = 'member',
                work_state = 'done',
                context_mode = 'organize',
                introduced_signature = NULL,
                introduced_request_id = NULL,
                handed_over_to = $1,
                updated_at = $2
          WHERE session_id = $3 AND matter_id = $4`,
        [toSessionId, now, oldId, matterId],
      );
    }

    const releasedSet = new Set<string>();

    for (const { delegation } of selfLoopPairs) {
      const blocked = blockingSupervisorOf(delegation);
      if (blocked) releasedSet.add(blocked);
      await tx.query(
        `UPDATE ${tables.delegations}
            SET status = 'completed',
                pending_callback = FALSE,
                pending_since = NULL,
                callback_revision = $1,
                callback_json = $2,
                last_summary = COALESCE(last_summary, $3),
                updated_at = $4,
                completed_at = COALESCE(completed_at, $5)
          WHERE id = $6`,
        [
          callback(delegation).revision + 1,
          encodePreservingChildOnly(delegation),
          SELF_LOOP_CLOSURE_SUMMARY,
          now,
          now,
          delegation.id,
        ],
      );
    }

    const transferredDelegations: MatterDelegation[] = [];
    for (const { delegation } of transferPairs) {
      const blocked = blockingSupervisorOf(delegation);
      if (blocked) releasedSet.add(blocked);
      const nextPending = nextPendingCallbackOnTransfer(
        delegation,
        matter.policy.autoWakeSupervisors,
      );
      const nextPendingSince = nextPending
        ? delegation.pendingCallback
          ? (delegation.pendingSince ?? now)
          : now
        : null;
      const res = await tx.query<DelegationRow>(
        `UPDATE ${tables.delegations}
            SET supervisor_session_id = $1,
                pending_callback = $2,
                pending_since = $3,
                callback_revision = $4,
                callback_json = $5,
                updated_at = $6
          WHERE id = $7
         RETURNING *`,
        [
          toSessionId,
          nextPending,
          nextPendingSince,
          callback(delegation).revision + 1,
          encodePreservingChildOnly(delegation),
          now,
          delegation.id,
        ],
      );
      transferredDelegations.push(mapDelegation(res.rows[0]));
    }

    await tx.query(manualOverrideSQL(tables.intakes, 'session_id=ANY($1::text[])'), [
      [toSessionId, ...demotedCoordinatorIds],
    ]);
    await tx.query(`UPDATE ${tables.matters} SET updated_at = $1 WHERE id = $2`, [now, matterId]);

    return {
      matterId,
      toSessionId,
      demotedCoordinatorIds,
      transferredDelegations,
      alreadySoleCoordinator: false,
      releasedSupervisors: [...releasedSet],
    };
  });
}
