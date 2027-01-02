import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { callback } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';
import { mapDelegation, mapMatter } from './store-logic.ts';
import { manualOverrideSQL, sqliteTables } from './store-intake.ts';
import {
  recordPendingSessionGroupSyncSqlite,
  type MatterSessionGroupPendingSync,
} from './store-session-group-sync.ts';
import type { BindingRow, DelegationRow, MatterRow } from './store-types.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import {
  assertNoHandoverCycles,
  blockingSupervisorOf,
  encodePreservingChildOnly,
  isSameHandoverAlreadyApplied,
  SELF_LOOP_CLOSURE_SUMMARY,
  transferDelegationState,
  validateHandoverInputs,
} from './store-handover-helpers.ts';

function collectSubtreeMatterIdsSqlite(db: DatabaseSync, rootMatterId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT ?
         UNION
         SELECT m.id FROM matters m INNER JOIN subtree s ON m.parent_id = s.id
       )
       SELECT id FROM subtree`,
    )
    .all(rootMatterId) as unknown as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export function handoverCoordinatorSqlite(
  db: DatabaseSync,
  matterId: string,
  input: StoreHandoverCoordinatorInput,
  isInFlightSend?: (requestId: string) => boolean,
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

    const subtreeIds = collectSubtreeMatterIdsSqlite(db, matterId);
    const subtreePlaceholders = placeholders(subtreeIds.length);
    const autoWakeByMatter = new Map<string, boolean>([
      [matterId, matter.policy.autoWakeSupervisors],
    ]);
    if (subtreeIds.length > 1) {
      const subMatterRows = db
        .prepare(
          `SELECT id, auto_wake_supervisors FROM matters WHERE id IN (${subtreePlaceholders})`,
        )
        .all(...subtreeIds) as unknown as Array<{
        id: string;
        auto_wake_supervisors: number | boolean;
      }>;
      for (const row of subMatterRows) {
        autoWakeByMatter.set(row.id, Boolean(row.auto_wake_supervisors));
      }
    }

    const targets = db
      .prepare('SELECT * FROM matter_sessions WHERE session_id=?')
      .all(toSessionId) as unknown as BindingRow[];
    const toRow = targets.find((r) => r.matter_id === matterId) ?? targets.find((r) => r.focused);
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
        const currentFrom = db
          .prepare('SELECT * FROM matter_sessions WHERE session_id = ? AND matter_id=?')
          .get(fromSessionId, matterId) as unknown as BindingRow | undefined;
        const remainingFrom = db
          .prepare(
            `SELECT 1 FROM matter_delegations
             WHERE matter_id IN (${subtreePlaceholders})
               AND supervisor_session_id = ?
               AND status NOT IN ('completed', 'cancelled')
             LIMIT 1`,
          )
          .get(...subtreeIds, fromSessionId);
        const remainingDir = db
          .prepare('SELECT 1 FROM matter_external_coordinators WHERE session_id = ? LIMIT 1')
          .get(fromSessionId);
        if (
          isSameHandoverAlreadyApplied({
            fromRow: currentFrom,
            toRow,
            matterId,
            toSessionId,
            targetContextMode,
            hasRemainingFromDelegations: Boolean(remainingFrom || remainingDir),
          })
        ) {
          db.exec('COMMIT');
          return {
            matterId,
            toSessionId,
            demotedCoordinatorIds: [],
            transferredDelegations: [],
            reboundDirectoryIds: [],
            alreadySoleCoordinator: true,
            releasedSupervisors: [],
          };
        }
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
         WHERE matter_id IN (${subtreePlaceholders})
           AND status NOT IN ('completed', 'cancelled')
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...subtreeIds) as unknown as DelegationRow[];
    const allOpenDelegations = openMatterRows.map(mapDelegation);

    const demotedSet = new Set(demotedCoordinatorIds);
    const affectedPairs = openMatterRows
      .map((row, idx) => ({ row, delegation: allOpenDelegations[idx]! }))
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
        reboundDirectoryIds: [],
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
         WHERE session_id = ? AND matter_id=?`,
      ).run(targetContextMode, introSig, introReq, now, toSessionId, matterId);
    } else {
      db.prepare(
        `INSERT INTO matter_sessions(
           session_id, matter_id, role, context_mode, work_state,
           introduced_signature, introduced_request_id, handed_over_to, joined_at, updated_at, focused
         ) VALUES(?, ?, 'coordinator', ?, 'active', NULL, NULL, NULL, ?, ?, ?)
         ON CONFLICT(session_id) WHERE focused DO UPDATE SET
           matter_id = excluded.matter_id,
           role = 'coordinator',
           context_mode = excluded.context_mode,
           work_state = 'active',
           introduced_signature = NULL,
           introduced_request_id = NULL,
           handed_over_to = NULL,
           joined_at = excluded.joined_at,
           updated_at = excluded.updated_at`,
      ).run(
        toSessionId,
        matterId,
        targetContextMode,
        now,
        now,
        (input.preserveFocus || targets.length > 1) && toRow ? 0 : 1,
      );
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
    const compressStmt = db.prepare(
      `WITH RECURSIVE retired_chain(session_id) AS (
         SELECT session_id
         FROM matter_sessions
         WHERE matter_id = ? AND handed_over_to = ? AND session_id != ?
         UNION
         SELECT ms.session_id
         FROM matter_sessions ms
         INNER JOIN retired_chain rc ON ms.handed_over_to = rc.session_id
         WHERE ms.matter_id = ? AND ms.session_id != ?
       )
       UPDATE matter_sessions
       SET handed_over_to = ?,
           updated_at = ?
       WHERE matter_id = ?
         AND session_id IN (SELECT session_id FROM retired_chain)`,
    );
    for (const oldId of demotedCoordinatorIds) {
      demoteStmt.run(toSessionId, now, oldId, matterId);
      // Path-compress historical retired pointers so every ancestor points in 1 hop to toSessionId without cycles.
      compressStmt.run(
        matterId,
        oldId,
        toSessionId,
        matterId,
        toSessionId,
        toSessionId,
        now,
        matterId,
      );
      const other = db
        .prepare(
          "SELECT matter_id FROM matter_sessions WHERE session_id=? AND role='coordinator' AND work_state='active' ORDER BY focused DESC, joined_at DESC LIMIT 1",
        )
        .get(oldId);
      if (other) {
        db.prepare(
          'UPDATE matter_sessions SET focused=FALSE WHERE session_id=? AND matter_id=?',
        ).run(oldId, matterId);
        db.prepare(
          'UPDATE matter_sessions SET focused=TRUE WHERE session_id=? AND matter_id=?',
        ).run(oldId, other.matter_id);
      }
    }

    const releasedSet = new Set<string>();

    const closeSelfLoopStmt = db.prepare(
      `UPDATE matter_delegations
       SET status = 'completed',
           pending_callback = 0,
           pending_since = NULL,
           callback_revision = ?,
           callback_json = ?,
           close_reason = 'explicit',
           rearm_meta_json = NULL,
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
           status = ?,
           escalation_json = ?,
           escalation_claim_request_id = CASE WHEN ? = 1 THEN NULL ELSE escalation_claim_request_id END,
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
      const autoWake =
        autoWakeByMatter.get(delegation.matterId) ?? matter.policy.autoWakeSupervisors;
      const next = transferDelegationState(
        delegation,
        autoWake,
        now,
        input.acceptedCallbackRequests,
        isInFlightSend,
      );
      const updatedRow = transferStmt.get(
        toSessionId,
        next.status,
        next.escalationJson,
        next.clearClaim ? 1 : 0,
        next.pendingCallback ? 1 : 0,
        next.pendingSince,
        callback(delegation).revision + 1,
        next.callbackJson ?? encodePreservingChildOnly(delegation),
        now,
        delegation.id,
      ) as unknown as DelegationRow;
      transferredDelegations.push(mapDelegation(updatedRow));
    }

    const reboundDirectoryIds: string[] = [];
    if (demotedCoordinatorIds.length > 0) {
      const dirPlaceholders = placeholders(demotedCoordinatorIds.length);
      const dirRows = db
        .prepare(
          `UPDATE matter_external_coordinators
           SET session_id = ?, updated_at = ?
           WHERE session_id IN (${dirPlaceholders})
           RETURNING id`,
        )
        .all(toSessionId, now, ...demotedCoordinatorIds) as unknown as Array<{ id: string }>;
      for (const row of dirRows) reboundDirectoryIds.push(row.id);
    }

    const override = db.prepare(
      manualOverrideSQL(
        sqliteTables.intakes,
        'session_id=$1 AND (target_matter_id=$2 OR target_matter_id IS NULL)',
      ),
    );
    for (const id of [toSessionId, ...demotedCoordinatorIds])
      override.run({ $1: id, $2: matterId });
    db.prepare('UPDATE matters SET updated_at = ? WHERE id = ?').run(now, matterId);

    let pendingSessionGroupSync: MatterSessionGroupPendingSync | undefined;
    const syncDemotedIds = demotedCoordinatorIds.filter((id) => id !== toSessionId);
    if (!input.skipSessionGroupSync && syncDemotedIds.length > 0) {
      pendingSessionGroupSync = recordPendingSessionGroupSyncSqlite(db, {
        operationId: input.requestId?.trim() || randomUUID(),
        matterId,
        matterTitle: matter.title,
        demotedSessionIds: syncDemotedIds,
        toSessionId,
        reason: input.sessionGroupSyncReason?.trim() || 'matter_handover',
      });
    }

    db.exec('COMMIT');

    return {
      matterId,
      toSessionId,
      demotedCoordinatorIds,
      transferredDelegations,
      reboundDirectoryIds,
      alreadySoleCoordinator: false,
      releasedSupervisors: [...releasedSet],
      ...(pendingSessionGroupSync && { pendingSessionGroupSync }),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
