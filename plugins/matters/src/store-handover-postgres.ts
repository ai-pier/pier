import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { callback } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';
import { mapDelegation, mapMatter } from './store-logic.ts';
import { manualOverrideSQL } from './store-intake.ts';
import {
  recordPendingSessionGroupSyncInPgTx,
  type MatterSessionGroupPendingSync,
} from './store-session-group-sync.ts';
import type { BindingRow, DelegationRow, MatterRow } from './store-types.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type { PostgresMattersTables } from './store-postgres-schema.ts';
import {
  assertNoHandoverCycles,
  blockingSupervisorOf,
  encodePreservingChildOnly,
  isSameHandoverAlreadyApplied,
  SELF_LOOP_CLOSURE_SUMMARY,
  transferDelegationState,
  validateHandoverInputs,
} from './store-handover-helpers.ts';

export async function handoverCoordinatorPostgres(
  db: PluginPostgresDatabaseContext,
  tables: PostgresMattersTables,
  matterId: string,
  input: StoreHandoverCoordinatorInput,
  isInFlightSend?: (requestId: string) => boolean,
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

    const subtreeRes = await tx.query<{ id: string; auto_wake_supervisors: boolean }>(
      `WITH RECURSIVE subtree(id, auto_wake_supervisors) AS (
         SELECT id, auto_wake_supervisors FROM ${tables.matters} WHERE id = $1
         UNION
         SELECT m.id, m.auto_wake_supervisors
         FROM ${tables.matters} m
         INNER JOIN subtree s ON m.parent_id = s.id
       )
       SELECT id, auto_wake_supervisors FROM subtree`,
      [matterId],
    );
    const subtreeIds = subtreeRes.rows.map((r) => r.id);
    const autoWakeByMatter = new Map<string, boolean>(
      subtreeRes.rows.map((r) => [r.id, Boolean(r.auto_wake_supervisors)]),
    );

    const toRes = await tx.query<BindingRow>(
      `SELECT * FROM ${tables.sessions} WHERE session_id = $1 FOR UPDATE`,
      [toSessionId],
    );
    const toRow =
      toRes.rows.find((r) => r.matter_id === matterId) ?? toRes.rows.find((r) => r.focused);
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
        const currentFrom = (
          await tx.query<BindingRow>(
            `SELECT * FROM ${tables.sessions} WHERE session_id = $1 AND matter_id=$2 FOR UPDATE`,
            [fromSessionId, matterId],
          )
        ).rows[0];
        const remainingFrom = (
          await tx.query<{ id: string }>(
            `SELECT id FROM ${tables.delegations}
             WHERE matter_id = ANY($1::text[])
               AND supervisor_session_id = $2
               AND status NOT IN ('completed', 'cancelled')
             LIMIT 1`,
            [subtreeIds, fromSessionId],
          )
        ).rows[0];
        const remainingDir = (
          await tx.query<{ id: string }>(
            `SELECT id FROM ${tables.externalCoordinators} WHERE session_id = $1 LIMIT 1`,
            [fromSessionId],
          )
        ).rows[0];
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

    const openRes = await tx.query<DelegationRow>(
      `SELECT * FROM ${tables.delegations}
       WHERE matter_id = ANY($1::text[])
         AND status NOT IN ('completed', 'cancelled')
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [subtreeIds],
    );
    const openMatterRows = openRes.rows;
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
      await tx.query(
        `UPDATE ${tables.sessions}
            SET role = 'coordinator',
                context_mode = $1,
                work_state = 'active',
                introduced_signature = $2,
                introduced_request_id = $3,
                handed_over_to = NULL,
                updated_at = $4
          WHERE session_id = $5 AND matter_id=$6`,
        [targetContextMode, introSig, introReq, now, toSessionId, matterId],
      );
    } else {
      await tx.query(
        `INSERT INTO ${tables.sessions} (
           session_id, matter_id, role, context_mode, work_state,
           introduced_signature, introduced_request_id, handed_over_to, joined_at, updated_at, focused
         ) VALUES ($1, $2, 'coordinator', $3, 'active', NULL, NULL, NULL, $4, $5, $6)
         ON CONFLICT (session_id) WHERE focused DO UPDATE SET
           matter_id = EXCLUDED.matter_id,
           role = 'coordinator',
           context_mode = EXCLUDED.context_mode,
           work_state = 'active',
           introduced_signature = NULL,
           introduced_request_id = NULL,
           handed_over_to = NULL,
           joined_at = EXCLUDED.joined_at,
           updated_at = EXCLUDED.updated_at`,
        [
          toSessionId,
          matterId,
          targetContextMode,
          now,
          now,
          !((input.preserveFocus || toRes.rows.length > 1) && toRow),
        ],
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
      // Path-compress historical retired pointers so every ancestor points in 1 hop to toSessionId without cycles.
      await tx.query(
        `WITH RECURSIVE retired_chain(session_id) AS (
           SELECT session_id
           FROM ${tables.sessions}
           WHERE matter_id = $1 AND handed_over_to = $2 AND session_id != $3
           UNION
           SELECT ms.session_id
           FROM ${tables.sessions} ms
           INNER JOIN retired_chain rc ON ms.handed_over_to = rc.session_id
           WHERE ms.matter_id = $1 AND ms.session_id != $3
         )
         UPDATE ${tables.sessions}
            SET handed_over_to = $3,
                updated_at = $4
          WHERE matter_id = $1
            AND session_id IN (SELECT session_id FROM retired_chain)`,
        [matterId, oldId, toSessionId, now],
      );
      const other = (
        await tx.query<{ matter_id: string }>(
          `SELECT matter_id FROM ${tables.sessions} WHERE session_id=$1 AND role='coordinator' AND work_state='active' ORDER BY focused DESC, joined_at DESC LIMIT 1`,
          [oldId],
        )
      ).rows[0];
      if (other) {
        await tx.query(
          `UPDATE ${tables.sessions} SET focused=FALSE WHERE session_id=$1 AND matter_id=$2`,
          [oldId, matterId],
        );
        await tx.query(
          `UPDATE ${tables.sessions} SET focused=TRUE WHERE session_id=$1 AND matter_id=$2`,
          [oldId, other.matter_id],
        );
      }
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
                close_reason = 'explicit',
                rearm_meta_json = NULL,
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
      const autoWake =
        autoWakeByMatter.get(delegation.matterId) ?? matter.policy.autoWakeSupervisors;
      const next = transferDelegationState(
        delegation,
        autoWake,
        now,
        input.acceptedCallbackRequests,
        isInFlightSend,
      );
      const res = await tx.query<DelegationRow>(
        `UPDATE ${tables.delegations}
            SET supervisor_session_id = $1,
                status = $2,
                escalation_json = $3,
                escalation_claim_request_id = CASE WHEN $4 THEN NULL ELSE escalation_claim_request_id END,
                pending_callback = $5,
                pending_since = $6,
                callback_revision = $7,
                callback_json = $8,
                updated_at = $9
          WHERE id = $10
         RETURNING *`,
        [
          toSessionId,
          next.status,
          next.escalationJson,
          next.clearClaim,
          next.pendingCallback,
          next.pendingSince,
          callback(delegation).revision + 1,
          next.callbackJson ?? encodePreservingChildOnly(delegation),
          now,
          delegation.id,
        ],
      );
      transferredDelegations.push(mapDelegation(res.rows[0]!));
    }

    const reboundDirectoryIds: string[] = [];
    if (demotedCoordinatorIds.length > 0) {
      const dirRes = await tx.query<{ id: string }>(
        `UPDATE ${tables.externalCoordinators}
            SET session_id = $1,
                updated_at = $2
          WHERE session_id = ANY($3::text[])
         RETURNING id`,
        [toSessionId, now, demotedCoordinatorIds],
      );
      for (const row of dirRes.rows) reboundDirectoryIds.push(row.id);
    }

    await tx.query(
      manualOverrideSQL(
        tables.intakes,
        'session_id=ANY($1::text[]) AND (target_matter_id=$2 OR target_matter_id IS NULL)',
      ),
      [[toSessionId, ...demotedCoordinatorIds], matterId],
    );
    await tx.query(`UPDATE ${tables.matters} SET updated_at = $1 WHERE id = $2`, [now, matterId]);

    let pendingSessionGroupSync: MatterSessionGroupPendingSync | undefined;
    const syncDemotedIds = demotedCoordinatorIds.filter((id) => id !== toSessionId);
    if (!input.skipSessionGroupSync && syncDemotedIds.length > 0) {
      pendingSessionGroupSync = await recordPendingSessionGroupSyncInPgTx(tx, db.schema, {
        operationId: input.requestId?.trim() || randomUUID(),
        matterId,
        matterTitle: matter.title,
        demotedSessionIds: syncDemotedIds,
        toSessionId,
        reason: input.sessionGroupSyncReason?.trim() || 'matter_handover',
      });
    }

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
  });
}
