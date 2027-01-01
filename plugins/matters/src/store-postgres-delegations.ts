import { requireSingle, intakeSQL, manualOverrideSQL } from './store-intake.ts';
import {
  CallbackReleases,
  callbackAfterEdit,
  claimable,
  transition,
  type CallbackBatch,
} from './callback-state.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  delegationStatuses,
  matterGrantModes,
  matterLimits,
  type AssignMatterSessionInput,
  type IssueMatterGrantInput,
  type IssuedMatterGrant,
  type Matter,
  type DelegationInput,
  type MatterDelegation,
  type MatterEscalation,
  type MatterGrantMode,
  type MatterGrantSummary,
  type MatterSessionBinding,
  type UpdateDelegationInput,
  type UpdateMatterSessionIndexInput,
} from './model.ts';
import {
  settleDelegationChildInPostgresTx,
  UNASSIGN_CANCEL_DEFAULT_SUMMARY,
} from './store-delegation-settlement.ts';
import {
  activeDelegationStatusSet,
  buildEscalationClaimToken,
  clampRounds,
  cleanOptional,
  cleanOptionalId,
  cleanRequired,
  hasDelegationCycleFromEdges,
  isSameEscalationDecision,
  mapDelegationInput,
  delegationInputValues,
  dispatchValues,
  type DelegationInputRow,
  mapDelegation,
  mapMatterGrant,
  parseEscalationClaimToken,
  resolveEscalationDecision,
  sha256Hex,
  signMatterGrantPayload,
  verifyMatterGrantSignature,
} from './store-logic.ts';
import { postgresMattersTables, type PostgresMattersTables } from './store-postgres-schema.ts';
import {
  claimDelegationEscalationAlertPostgres,
  listClaimedEscalationAlertsPostgres,
  listUnalertedSystemEscalationsPostgres,
  markDelegationEscalationAlertDeliveredPostgres,
  markDelegationEscalationAlertFailedPostgres,
  releaseDelegationEscalationAlertPostgres,
  type EscalationAlertClaimResult,
} from './store-escalation-alerts.ts';
import { normalizeDeliveryReceipt } from './delivery-receipt.ts';
import { mergeDoneWhenOnUpdate, normalizeDoneWhenInput } from './done-when.ts';
import {
  advanceStallProgress,
  clampDelegationStallTimeoutMs,
  initialStallWatchdogState,
} from './stall-watchdog.ts';
import type {
  DelegationRow,
  StoredDelegationInput,
  DelegationTransitionPatch,
  EscalationClaimResult,
  MatterDelegationFilter,
  MatterGrantRow,
} from './store-types.ts';

/**
 * Shared PostgreSQL MatterGrant and Delegation persistence base class for `PostgresMattersStore`.
 */
export abstract class PostgresMattersDelegationsBase {
  readonly callbackReleases = new CallbackReleases();
  protected readonly db: PluginPostgresDatabaseContext;
  protected readonly tables: PostgresMattersTables;
  protected grantSigningKey = '';
  protected rev = 1;
  protected initialized = false;
  protected closed = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.tables = postgresMattersTables(db.schema);
  }

  get revision(): number {
    return this.rev;
  }

  protected touch(): number {
    this.rev += 1;
    return this.rev;
  }

  protected ensureOpen(): void {
    if (this.closed) {
      throw new PierError('matters_store_closed', 'Matters store is already closed.', 500);
    }
    if (!this.initialized) {
      throw new Error('PostgresMattersStore has not been initialized; call await store.init()');
    }
  }

  abstract requireMatter(id: string): Promise<Matter>;
  abstract getBinding(
    sessionId: string,
    matterId?: string,
  ): Promise<MatterSessionBinding | undefined>;
  abstract assignSession(
    matterId: string,
    input: AssignMatterSessionInput,
  ): Promise<MatterSessionBinding>;
  abstract recordSessionDigest(sessionId: string, digest: string): Promise<void>;
  abstract updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): Promise<MatterSessionBinding>;

  async issueMatterGrant(
    matterId: string,
    input: IssueMatterGrantInput & { issuedBy?: string } = {},
  ): Promise<IssuedMatterGrant> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const mode: MatterGrantMode = input.mode ?? 'read-only';
    if (!matterGrantModes.includes(mode)) {
      throw new PierError('invalid_request', '事项授权模式无效。', 400);
    }
    const ttlSeconds = input.ttlSeconds ?? 3600;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 30 * 86400) {
      throw new PierError('invalid_request', '事项授权有效期需在 1 秒至 30 天之间。', 400);
    }
    const subject = cleanOptionalId(input.subject, '授权主体标识', 256) ?? null;
    const issuedBy = cleanOptionalId(input.issuedBy, '签发者标识', 256) ?? null;
    const grantId = randomUUID();
    const nonce = randomBytes(24).toString('base64url');
    const payload = `${grantId}.${nonce}`;
    const signature = signMatterGrantPayload(this.grantSigningKey, matterId, mode, payload);
    const token = `pmg_${payload}.${signature}`;
    const now = Date.now();
    const expiresMs = now + Math.trunc(ttlSeconds) * 1000;
    const createdAt = new Date(now).toISOString();
    await this.db.transaction(async (tx) => {
      await tx.query(`DELETE FROM ${this.tables.grants} WHERE expires <= $1`, [now]);
      await tx.query(
        `INSERT INTO ${this.tables.grants}
           (id, digest, matter_id, mode, subject, issued_by, expires, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [grantId, sha256Hex(token), matterId, mode, subject, issuedBy, expiresMs, createdAt],
      );
    });
    return {
      grantId,
      matterId,
      mode,
      ...(subject && { subject }),
      ...(issuedBy && { issuedBy }),
      expiresAt: new Date(expiresMs).toISOString(),
      createdAt,
      token,
    };
  }

  async resolveMatterGrant(token: string): Promise<MatterGrantSummary | undefined> {
    this.ensureOpen();
    if (!token.startsWith('pmg_')) return undefined;
    const parts = token.slice(4).split('.');
    if (parts.length !== 3) return undefined;
    const [grantId, nonce, providedSig] = parts;
    if (!grantId || !nonce || !providedSig) return undefined;
    const now = Date.now();
    const res = await this.db.query<MatterGrantRow>(
      `SELECT g.id, g.matter_id, g.mode, g.subject, g.issued_by, g.expires, g.created_at
         FROM ${this.tables.grants} g
         JOIN ${this.tables.matters} m ON m.id = g.matter_id
        WHERE g.id = $1 AND g.digest = $2 AND g.expires > $3`,
      [grantId, sha256Hex(token), now],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const mode = row.mode as MatterGrantMode;
    if (
      !verifyMatterGrantSignature(
        this.grantSigningKey,
        row.matter_id,
        mode,
        `${grantId}.${nonce}`,
        providedSig,
      )
    ) {
      return undefined;
    }
    return mapMatterGrant(row);
  }

  async listMatterGrants(matterId: string): Promise<MatterGrantSummary[]> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const now = Date.now();
    await this.db.query(`DELETE FROM ${this.tables.grants} WHERE expires <= $1`, [now]);
    const res = await this.db.query<MatterGrantRow>(
      `SELECT id, matter_id, mode, subject, issued_by, expires, created_at
         FROM ${this.tables.grants}
        WHERE matter_id = $1
        ORDER BY created_at DESC`,
      [matterId],
    );
    return res.rows.map(mapMatterGrant);
  }

  async revokeMatterGrant(matterId: string, grantId: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(
      `DELETE FROM ${this.tables.grants} WHERE id = $1 AND matter_id = $2`,
      [grantId, matterId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  protected async listDelegationsWith(
    executor: PluginSqlExecutor,
    filter?: MatterDelegationFilter,
  ): Promise<MatterDelegation[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.matterId) {
      params.push(filter.matterId);
      clauses.push(`matter_id = $${params.length}`);
    }
    if (filter?.supervisorSessionId) {
      params.push(filter.supervisorSessionId);
      clauses.push(`supervisor_session_id = $${params.length}`);
    }
    if (filter?.childSessionId) {
      params.push(filter.childSessionId);
      clauses.push(`child_session_id = $${params.length}`);
    }
    if (filter?.statuses?.length) {
      const valid = filter.statuses.filter((status) => delegationStatuses.includes(status));
      if (!valid.length) return [];
      if (valid.length === 1 && valid[0] === 'needs-human') {
        clauses.push("status = 'needs-human'");
      } else {
        params.push(valid);
        clauses.push(`status = ANY($${params.length}::text[])`);
      }
    }
    if (filter?.onlyOpen) {
      clauses.push(`status NOT IN ('completed','cancelled')`);
    }
    if (filter?.onlyDispatching) {
      clauses.push(
        `id IN (SELECT delegation_id FROM ${this.tables.delegationInputs} WHERE state IN ('dispatching','unknown'))`,
      );
    }
    if (filter?.onlyCallbacks) {
      clauses.push(
        "status IN ('reviewing','waiting-approval') AND (pending_callback OR callback_json IS NOT NULL)",
      );
    }
    if (filter?.onlyPendingCallbacks) {
      clauses.push('pending_callback = TRUE');
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const res = await executor.query<DelegationRow>(
      `SELECT * FROM ${this.tables.delegations}${where} ORDER BY updated_at DESC, created_at ASC, id ASC`,
      params,
    );
    return res.rows.map(mapDelegation);
  }

  async listDelegations(filter?: MatterDelegationFilter): Promise<MatterDelegation[]> {
    this.ensureOpen();
    return this.listDelegationsWith(this.db, filter);
  }

  async getDelegation(id: string): Promise<MatterDelegation | undefined> {
    this.ensureOpen();
    const res = await this.db.query<DelegationRow>(
      `SELECT * FROM ${this.tables.delegations} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapDelegation(res.rows[0]) : undefined;
  }

  async requireDelegation(id: string): Promise<MatterDelegation> {
    const delegation = await this.getDelegation(id);
    if (!delegation) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
    return delegation;
  }

  async wouldCreateDelegationCycle(
    supervisorSessionId: string,
    childSessionId: string,
    ignoreDelegationId?: string,
  ): Promise<boolean> {
    this.ensureOpen();
    if (supervisorSessionId === childSessionId) return true;
    const open = await this.listDelegations({ onlyOpen: true });
    return hasDelegationCycleFromEdges(
      open,
      supervisorSessionId,
      childSessionId,
      ignoreDelegationId,
    );
  }

  async hasOpenChildDelegations(supervisorSessionId: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query<{ ok: number }>(
      `SELECT 1 AS ok
         FROM ${this.tables.delegations}
        WHERE supervisor_session_id = $1
          AND (status IN ('active','reviewing','waiting-approval') OR pending_callback = TRUE)
        LIMIT 1`,
      [supervisorSessionId],
    );
    return res.rows.length > 0;
  }

  async markWorktreeCleaned(id: string) {
    this.ensureOpen();
    await this.db.query(
      `UPDATE ${this.tables.delegations} SET worktree_managed = FALSE, updated_at = $2 WHERE id = $1`,
      [id, new Date().toISOString()],
    );
    this.touch();
  }

  async createDelegation(input: StoredDelegationInput): Promise<MatterDelegation> {
    this.ensureOpen();
    const matter = await this.requireMatter(input.matterId);
    const supervisor = cleanRequired(input.supervisorSessionId, '主控会话 ID', 200);
    const child = cleanRequired(input.childSessionId, '子会话 ID', 200);
    const goal = cleanRequired(input.goal, '任务目标', matterLimits.goalChars);
    const acceptanceCriteria = cleanOptional(
      input.acceptanceCriteria,
      '验收标准',
      matterLimits.acceptanceChars,
    );
    if (await this.wouldCreateDelegationCycle(supervisor, child)) {
      throw new PierError(
        'delegation_cycle',
        '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
        409,
      );
    }
    const maxAutoRounds = clampRounds(input.maxAutoRounds, matter.policy.defaultMaxAutoRounds);
    const now = new Date().toISOString();
    const doneWhen = normalizeDoneWhenInput(input.doneWhen, now);
    const stallTimeoutMs = clampDelegationStallTimeoutMs(input.stallTimeoutMs);
    const stallWatchdog = initialStallWatchdogState(now, 'created');
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO ${this.tables.delegations} (
        id, matter_id, supervisor_session_id, child_session_id, goal, acceptance_criteria,
        done_when_json, stall_timeout_ms, stall_watchdog_json,
        status, auto_rounds, max_auto_rounds, pending_callback, created_at, updated_at,
          dispatch_mode, cwd, device_id, target_delegation_id, worktree_managed,
          worktree_path, worktree_branch, worktree_repo_root, worktree_base_branch, worktree_base_commit
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', 0, $10, FALSE, $11, $12,
        $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      [
        id,
        matter.id,
        supervisor,
        child,
        goal,
        acceptanceCriteria || null,
        doneWhen ? JSON.stringify(doneWhen) : null,
        stallTimeoutMs ?? null,
        JSON.stringify(stallWatchdog),
        maxAutoRounds,
        now,
        now,
        ...dispatchValues(input, { booleanManaged: true }),
      ],
    );
    const supBinding =
      (await this.getBinding(supervisor, matter.id)) ?? (await this.getBinding(supervisor));
    if (!supBinding) {
      await this.assignSession(matter.id, {
        sessionId: supervisor,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
    } else if (supBinding.role !== 'coordinator') {
      await this.assignSession(supBinding.matterId, {
        sessionId: supervisor,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
    }
    const childBinding = await this.getBinding(child);
    if (!childBinding) {
      await this.assignSession(matter.id, {
        sessionId: child,
        role: 'member',
        contextMode: 'collaborate',
      });
    }
    this.touch();
    return this.requireDelegation(id);
  }

  async updateDelegation(
    id: string,
    input: UpdateDelegationInput,
    unknownClaim?: MatterDelegation['pendingEscalationClaim'],
  ): Promise<MatterDelegation> {
    this.ensureOpen();
    const txResult = await this.db.transaction(async (tx) => {
      const rowRes = await tx.query<DelegationRow>(
        `SELECT * FROM ${this.tables.delegations} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rowRes.rows[0];
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const current = mapDelegation(row);
      const supervisor =
        input.supervisorSessionId !== undefined
          ? cleanRequired(input.supervisorSessionId, '主控会话 ID', 200)
          : current.supervisorSessionId;
      const status = input.status ?? current.status;
      if (!delegationStatuses.includes(status)) {
        throw new PierError('invalid_request', '托管任务状态无效。', 400);
      }
      if (
        activeDelegationStatusSet.has(status) &&
        (supervisor !== current.supervisorSessionId ||
          !activeDelegationStatusSet.has(current.status))
      ) {
        const open = await this.listDelegationsWith(tx, { onlyOpen: true });
        if (hasDelegationCycleFromEdges(open, supervisor, current.childSessionId, id)) {
          throw new PierError(
            'delegation_cycle',
            '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
            409,
          );
        }
      }
      const goal =
        input.goal !== undefined
          ? cleanRequired(input.goal, '任务目标', matterLimits.goalChars)
          : current.goal;
      const acceptanceCriteria =
        input.acceptanceCriteria !== undefined
          ? cleanOptional(input.acceptanceCriteria, '验收标准', matterLimits.acceptanceChars) ||
            null
          : (current.acceptanceCriteria ?? null);
      const maxAutoRounds = clampRounds(input.maxAutoRounds, current.maxAutoRounds);
      const autoRounds = input.resetAutoRounds ? 0 : current.autoRounds;
      const lastSummary =
        input.lastSummary !== undefined
          ? cleanOptional(input.lastSummary, '进展摘要', 2000) || null
          : (current.lastSummary ?? null);
      const receipt =
        input.receipt === undefined
          ? current.receipt
          : input.receipt === null
            ? undefined
            : normalizeDeliveryReceipt(input.receipt);
      const receiptJson = receipt ? JSON.stringify(receipt) : null;
      let sanitizedInputEscalation: MatterEscalation | undefined;
      if (input.escalation !== undefined && input.escalation !== null) {
        const {
          escalationRevision: _ignoredRev,
          resolvedRequestId: _ignoredReqId,
          resolvedTarget: _ignoredTarget,
          resolvedOptionIndex: _ignoredOptIdx,
          ...clientEscalation
        } = input.escalation;
        sanitizedInputEscalation = clientEscalation;
      }
      let escalation: MatterEscalation | undefined = current.escalation;
      if (input.escalation === null) escalation = undefined;
      else if (sanitizedInputEscalation !== undefined) {
        escalation = {
          ...sanitizedInputEscalation,
          ...(current.escalation?.escalationRevision !== undefined && {
            escalationRevision: current.escalation.escalationRevision,
          }),
          ...(current.escalation?.resolvedRequestId !== undefined && {
            resolvedRequestId: current.escalation.resolvedRequestId,
          }),
          ...(current.escalation?.resolvedTarget !== undefined && {
            resolvedTarget: current.escalation.resolvedTarget,
          }),
          ...(current.escalation?.resolvedOptionIndex !== undefined && {
            resolvedOptionIndex: current.escalation.resolvedOptionIndex,
          }),
        };
      }
      const supervisorChanged = supervisor !== current.supervisorSessionId;
      const optionsChanged =
        JSON.stringify(escalation?.options ?? null) !==
        JSON.stringify(current.escalation?.options ?? null);
      const isNewEscalation =
        (status === 'needs-human' && current.status !== 'needs-human') ||
        (status === 'needs-human' &&
          (supervisorChanged ||
            optionsChanged ||
            (sanitizedInputEscalation !== undefined &&
              !sanitizedInputEscalation.resolvedAt &&
              sanitizedInputEscalation.raisedAt !== current.escalation?.raisedAt)));
      if (
        unknownClaim &&
        (current.pendingEscalationClaim?.requestId !== unknownClaim.requestId ||
          current.escalationRevision !== unknownClaim.escalationRevision)
      )
        throw new PierError('delegation_changed', '托管任务已变化，请重新核对。', 409);
      const clearingEscalationOnExit = status !== 'needs-human' && input.escalation === null;
      if (
        row.escalation_claim_request_id &&
        (supervisorChanged ||
          (optionsChanged && !clearingEscalationOnExit) ||
          (status === 'needs-human' && isNewEscalation) ||
          (status !== current.status &&
            (status === 'paused-by-human' ||
              (status === 'active' && !(clearingEscalationOnExit && unknownClaim)))))
      ) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '当前升级项正在拍板处理中，暂不可转交主控、修改拍板选项或变更恢复状态。',
          409,
        );
      }
      const escalationRevision = isNewEscalation
        ? current.escalationRevision + 1
        : current.escalationRevision;
      if (isNewEscalation && escalation) {
        const {
          resolvedAt: _prevResolvedAt,
          resolution: _prevResolution,
          resolvedRequestId: _prevResolvedReqId,
          resolvedTarget: _prevResolvedTarget,
          resolvedOptionIndex: _prevResolvedOptIdx,
          ...freshEscalation
        } = escalation;
        escalation = { ...freshEscalation, escalationRevision };
      }
      const clearClaim = isNewEscalation || status !== 'needs-human';
      const now = new Date().toISOString();
      const mergedDoneWhen = mergeDoneWhenOnUpdate(
        current.doneWhen,
        input.doneWhen,
        input.doneWhenUpdates,
        now,
      );
      const doneWhenJson = mergedDoneWhen.items ? JSON.stringify(mergedDoneWhen.items) : null;
      const stallTimeoutMs = clampDelegationStallTimeoutMs(
        input.stallTimeoutMs,
        current.stallTimeoutMs,
      );
      const nextStallWatchdog =
        status === 'active' && current.status !== 'active'
          ? advanceStallProgress(current.stallWatchdog, now, 'resumed')
          : mergedDoneWhen.progressed
            ? advanceStallProgress(current.stallWatchdog, now, 'checklist')
            : status === 'active' &&
                input.lastSummary !== undefined &&
                lastSummary !== (current.lastSummary ?? null)
              ? advanceStallProgress(current.stallWatchdog, now, 'note')
              : current.stallWatchdog;
      const isTerminal = status === 'completed' || status === 'cancelled';
      const completedAt = isTerminal ? (current.completedAt ?? now) : null;
      const edited = callbackAfterEdit(current, input);
      const finalStatus = edited.recoveredStatus ?? status;
      const finalEscalation = edited.recoveredStatus ? undefined : escalation;
      const finalClearClaim = clearClaim || Boolean(edited.recoveredStatus);
      const pendingCallback = edited.recoveredStatus
        ? true
        : (finalStatus === 'reviewing' || finalStatus === 'waiting-approval') &&
          current.pendingCallback;
      const pendingSince = pendingCallback ? (current.pendingSince ?? now) : null;

      await tx.query(
        `UPDATE ${this.tables.delegations}
            SET supervisor_session_id = $1, goal = $2, acceptance_criteria = $3,
                done_when_json = $4, stall_timeout_ms = $5, stall_watchdog_json = $6,
                status = $7, auto_rounds = $8, max_auto_rounds = $9, last_summary = $10,
                receipt_json = $11, escalation_json = $12, escalation_revision = $13,
                escalation_claim_request_id = CASE WHEN $14 THEN NULL ELSE escalation_claim_request_id END,
                pending_callback = $15, pending_since = $16, updated_at = $17, completed_at = $18,
                callback_revision = $19, callback_json = $20, close_reason = $21, rearm_meta_json = $22
          WHERE id = $23`,
        [
          supervisor,
          goal,
          acceptanceCriteria,
          doneWhenJson,
          stallTimeoutMs ?? null,
          nextStallWatchdog ? JSON.stringify(nextStallWatchdog) : null,
          finalStatus,
          autoRounds,
          maxAutoRounds,
          lastSummary,
          receiptJson,
          finalEscalation ? JSON.stringify(finalEscalation) : null,
          escalationRevision,
          finalClearClaim,
          pendingCallback,
          pendingSince,
          now,
          completedAt,
          edited.revision,
          edited.json,
          edited.closeReason,
          edited.rearmMetaJson,
          id,
        ],
      );
      if (current.status !== 'active' && status === 'active') {
        await tx.query(
          `DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 AND state!='dispatching'`,
          [id],
        );
      }
      if (
        (finalStatus === 'completed' || finalStatus === 'cancelled') &&
        current.status !== finalStatus
      ) {
        await settleDelegationChildInPostgresTx(tx, this.tables, {
          matterId: current.matterId,
          childSessionId: current.childSessionId,
          summary: lastSummary,
          now,
        });
      }
      return {
        released: edited.released,
        promoteSupervisor:
          supervisorChanged && activeDelegationStatusSet.has(finalStatus)
            ? { sessionId: supervisor, matterId: current.matterId }
            : undefined,
      };
    });
    this.callbackReleases.committed(txResult.released);
    if (txResult.promoteSupervisor) {
      const supBinding = await this.getBinding(txResult.promoteSupervisor.sessionId);
      if (!supBinding) {
        await this.assignSession(txResult.promoteSupervisor.matterId, {
          sessionId: txResult.promoteSupervisor.sessionId,
          role: 'coordinator',
          contextMode: 'collaborate',
        });
      } else if (supBinding.role !== 'coordinator' && supBinding.workState !== 'archived') {
        await this.assignSession(supBinding.matterId, {
          sessionId: txResult.promoteSupervisor.sessionId,
          role: 'coordinator',
          contextMode: 'collaborate',
        });
      }
    }
    this.touch();
    return this.requireDelegation(id);
  }

  async reassignSessionLineage(
    oldSessionId: string,
    newSessionId: string,
  ): Promise<{ supervisorDelegations: number; childDelegations: number }> {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId)
      return { supervisorDelegations: 0, childDelegations: 0 };
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const supervisor = await tx.query(
        `UPDATE ${this.tables.delegations}
            SET supervisor_session_id = $1, updated_at = $2, callback_revision = callback_revision + 1, callback_json = NULL
          WHERE supervisor_session_id = $3 AND status NOT IN ('completed', 'cancelled')`,
        [newSessionId, now, oldSessionId],
      );
      const child = await tx.query(
        `UPDATE ${this.tables.delegations}
            SET child_session_id = $1, updated_at = $2, callback_revision = callback_revision + 1, callback_json = NULL
          WHERE child_session_id = $3 AND status NOT IN ('completed', 'cancelled')`,
        [newSessionId, now, oldSessionId],
      );
      this.touch();
      return {
        supervisorDelegations: supervisor.rowCount ?? 0,
        childDelegations: child.rowCount ?? 0,
      };
    });
  }

  async claimCallbacks(batch: CallbackBatch): Promise<MatterDelegation[]> {
    this.ensureOpen();
    const result = await this.db.transaction(async (tx) => {
      // Serialize even disjoint snapshots of the same supervisor. Do not hold
      // a transaction during native I/O.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        this.tables.delegations + ':' + batch.supervisor,
      ]);
      const supRes = await tx.query<{
        role: string;
        work_state: string;
        handed_over_to: string | null;
      }>(
        `SELECT role, work_state, handed_over_to FROM ${this.tables.sessions} WHERE session_id = $1 AND focused FOR SHARE`,
        [batch.supervisor],
      );
      const supRow = supRes.rows[0];
      if (
        !supRow ||
        supRow.role !== 'coordinator' ||
        supRow.work_state === 'archived' ||
        Boolean(supRow.handed_over_to)
      ) {
        return [];
      }
      const { rows } = await tx.query<DelegationRow>(
        `SELECT * FROM ${this.tables.delegations}
        WHERE supervisor_session_id=$1 AND status IN ('reviewing','waiting-approval')
        AND (pending_callback OR callback_json IS NOT NULL) ORDER BY id FOR UPDATE`,
        [batch.supervisor],
      );
      const claims = claimable(batch, rows.map(mapDelegation));
      if (!claims.length) return [];
      const now = new Date().toISOString();
      const updated = await tx.query<DelegationRow>(
        `UPDATE ${this.tables.delegations} d SET
          pending_callback=FALSE, pending_since=NULL, callback_json=c.json,
          last_summary=COALESCE(c.digest,d.last_summary), updated_at=$2
          FROM jsonb_to_recordset($1::jsonb) AS c(id text, digest text, json text)
          WHERE d.id=c.id RETURNING d.*`,
        [JSON.stringify(claims), now],
      );
      await tx.query(
        `UPDATE ${this.tables.sessions} s SET last_digest=c.digest, updated_at=$2
          FROM jsonb_to_recordset($1::jsonb) AS c(child text, digest text)
          WHERE s.session_id=c.child AND c.digest IS NOT NULL`,
        [
          JSON.stringify(
            claims.map((c) => ({
              child: c.child,
              digest: c.digest?.slice(0, matterLimits.sessionDigestChars),
            })),
          ),
          now,
        ],
      );
      return updated.rows.map(mapDelegation);
    });
    if (result.length) this.touch();
    return result;
  }

  async listDelegationInputs(id: string) {
    this.ensureOpen();
    const { rows } = await this.db.query<DelegationInputRow>(
      `SELECT * FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 ORDER BY updated_at,request_id`,
      [id],
    );
    return rows.map(mapDelegationInput);
  }

  async upsertDelegationInput(id: string, input: DelegationInput, tx: PluginSqlExecutor = this.db) {
    this.ensureOpen();
    await tx.query(
      `INSERT INTO ${this.tables.delegationInputs}
        (delegation_id, request_id, state, delivery, turn_id, queued_id, client_message_id, text_preview, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(delegation_id,request_id) DO UPDATE SET
          state=excluded.state, delivery=excluded.delivery, turn_id=excluded.turn_id,
          queued_id=excluded.queued_id, client_message_id=excluded.client_message_id,
          text_preview=excluded.text_preview, updated_at=excluded.updated_at`,
      delegationInputValues(id, input),
    );
  }

  async clearDelegationInputs(id: string, tx: PluginSqlExecutor = this.db) {
    this.ensureOpen();
    await tx.query(`DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1`, [id]);
  }

  async hasHandledDelegationRequest(
    delegationId: string,
    requestId: string,
    tx: PluginSqlExecutor = this.db,
  ): Promise<boolean> {
    this.ensureOpen();
    const res = await tx.query<{ ok: number }>(
      `SELECT 1 AS ok FROM ${this.tables.delegationHandledRequests} WHERE delegation_id = $1 AND request_id = $2`,
      [delegationId, requestId],
    );
    return res.rows.length > 0;
  }

  private async recordHandledRequests(
    delegationId: string,
    requestIds: readonly string[],
    now: string,
    tx: PluginSqlExecutor,
  ) {
    const unique = [...new Set(requestIds.filter(Boolean))];
    if (!unique.length) return;
    await tx.query(
      `INSERT INTO ${this.tables.delegationHandledRequests} (delegation_id, request_id, handled_at)
       SELECT $1, req_id, $3 FROM unnest($2::text[]) AS req_id
       ON CONFLICT (delegation_id, request_id) DO NOTHING`,
      [delegationId, unique, now],
    );
  }

  async transitionDelegation(
    id: string,
    patch: DelegationTransitionPatch,
  ): Promise<MatterDelegation | undefined> {
    this.ensureOpen();
    const updated = await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<DelegationRow>(
        `SELECT * FROM ${this.tables.delegations} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = rows[0] ? mapDelegation(rows[0]) : undefined;
      if (
        current &&
        patch.rejectIfHandledRequestId &&
        (await this.hasHandledDelegationRequest(id, patch.rejectIfHandledRequestId, tx))
      ) {
        return;
      }
      if (current && patch.requireCoordinatorSupervisor) {
        const supRes = await tx.query<{
          matter_id: string;
          role: string;
          work_state: string;
          handed_over_to: string | null;
        }>(
          `SELECT matter_id, role, work_state, handed_over_to FROM ${this.tables.sessions} WHERE session_id = $1 FOR SHARE`,
          [current.supervisorSessionId],
        );
        const supRow = supRes.rows[0];
        if (
          !supRow ||
          supRow.matter_id !== current.matterId ||
          supRow.role !== 'coordinator' ||
          supRow.work_state === 'archived' ||
          Boolean(supRow.handed_over_to)
        ) {
          return;
        }
      }
      const v = current && transition(current, patch);
      if (!current || !v) return;
      if (
        !activeDelegationStatusSet.has(current.status) &&
        activeDelegationStatusSet.has(v.status)
      ) {
        const open = await this.listDelegationsWith(tx, { onlyOpen: true });
        if (
          current.supervisorSessionId === current.childSessionId ||
          hasDelegationCycleFromEdges(open, current.supervisorSessionId, current.childSessionId, id)
        ) {
          throw new PierError(
            'delegation_cycle',
            '不能形成循环托管关系（目标会话已是当前主控会话或其上级）。',
            409,
          );
        }
      }
      const res = await tx.query<DelegationRow>(
        `UPDATE ${this.tables.delegations}
            SET status = $1, auto_rounds = $2, last_child_activity = $3, last_summary = $4,
                escalation_json = $5, escalation_revision = $6,
                escalation_claim_request_id = CASE WHEN $7 THEN NULL ELSE escalation_claim_request_id END,
                pending_callback = $8, pending_since = $9, updated_at = $10, completed_at = $11,
                callback_revision = $12, callback_json = $13, close_reason = $14, rearm_meta_json = $15,
                stall_watchdog_json = $16, input_rev = input_rev + $18
          WHERE id = $17
         RETURNING *`,
        [
          v.status,
          v.autoRounds,
          v.activity,
          v.summary,
          v.escalation,
          v.escalationRevision,
          v.clearClaim,
          v.pending,
          v.pendingSince,
          v.now,
          v.completedAt,
          v.revision,
          v.json,
          v.closeReason,
          v.rearmMetaJson,
          v.stallWatchdogJson,
          id,
          Number(!!patch.bumpInputRev),
        ],
      );
      const handledToRecord: string[] = [
        ...(patch.consumedInputs ?? []),
        ...(patch.recordHandledRequestIds ?? []),
      ];
      if (patch.clearInputs) {
        const existingInputRows = await tx.query<{ request_id: string }>(
          `SELECT request_id FROM ${this.tables.delegationInputs} WHERE delegation_id = $1`,
          [id],
        );
        for (const r of existingInputRows.rows) handledToRecord.push(r.request_id);
      }
      if (patch.consumedInputs?.length)
        await tx.query(
          `DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 AND state IN ('dispatching','delivered','unknown')
          AND request_id = ANY($2::text[])`,
          [id, patch.consumedInputs],
        );
      if (patch.clearInputs) await this.clearDelegationInputs(id, tx);
      if (patch.clearSettledInputs)
        await tx.query(
          `DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 AND state!='dispatching'`,
          [id],
        );
      if (patch.clearUnknown)
        await tx.query(
          `DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 AND state='unknown'`,
          [id],
        );
      if (patch.input) await this.upsertDelegationInput(id, patch.input, tx);
      if (handledToRecord.length) await this.recordHandledRequests(id, handledToRecord, v.now, tx);
      const result = mapDelegation(res.rows[0]);
      if (patch.observation && result.status === 'completed') {
        await tx.query(
          `UPDATE ${this.tables.sessions} SET work_state='done',updated_at=$1
          WHERE session_id=$2 AND role='member' AND work_state='active'
          AND NOT EXISTS(SELECT 1 FROM ${this.tables.delegations} WHERE child_session_id=$2 AND status NOT IN ('completed','cancelled'))`,
          [v.now, result.childSessionId],
        );
      } else if (patch.restoreMemberWorkState && result.status === 'completed') {
        await tx.query(
          `UPDATE ${this.tables.sessions} SET work_state=$1,updated_at=$2
          WHERE session_id=$3 AND role='member' AND work_state='active'
          AND NOT EXISTS(SELECT 1 FROM ${this.tables.delegations} WHERE child_session_id=$3 AND status NOT IN ('completed','cancelled'))`,
          [patch.restoreMemberWorkState, v.now, result.childSessionId],
        );
      }
      return { result, released: v.released };
    });
    if (!updated) return;
    this.touch();
    this.callbackReleases.committed(updated.released);
    return updated.result;
  }

  async claimEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      optionIndex?: number;
      customText?: string;
      target: 'child' | 'supervisor';
      requestId: string;
    },
  ): Promise<EscalationClaimResult> {
    this.ensureOpen();
    return this.db.transaction(async (tx) => {
      const rowRes = await tx.query<DelegationRow>(
        `SELECT * FROM ${this.tables.delegations} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rowRes.rows[0];
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const delegation = mapDelegation(row);
      if (delegation.escalation?.resolvedRequestId === input.requestId) {
        const sameDecision =
          input.customText !== undefined
            ? delegation.escalation.resolvedOptionIndex === undefined &&
              delegation.escalation.resolution === input.customText.trim()
            : delegation.escalation.resolvedOptionIndex === input.optionIndex;
        if (
          delegation.escalationRevision !== input.escalationRevision ||
          delegation.escalation.resolvedTarget !== input.target ||
          !sameDecision
        ) {
          throw new PierError('request_conflict', '该请求标识已用于不同的拍板参数。', 409);
        }
        return {
          kind: 'already_resolved' as const,
          alreadyResolved: true as const,
          delegation,
          optionText: delegation.escalation.resolution ?? '',
        };
      }
      if (delegation.status !== 'needs-human') {
        throw new PierError(
          'escalation_already_resolved',
          '该升级项已处理或当前不在待拍板状态。',
          409,
        );
      }
      if (delegation.escalationRevision !== input.escalationRevision) {
        throw new PierError('escalation_revision_mismatch', '升级版本已变更，请刷新后重试。', 409);
      }
      const decision = resolveEscalationDecision(delegation.escalation?.options, input);
      if (row.escalation_claim_request_id) {
        const parsedToken = parseEscalationClaimToken(row.escalation_claim_request_id);
        const claimedRequestId = parsedToken?.requestId ?? row.escalation_claim_request_id;
        const claimedTarget: 'child' | 'supervisor' =
          parsedToken?.target === 'supervisor' || parsedToken?.target === 'child'
            ? parsedToken.target
            : input.target;
        const claimedDecision =
          parsedToken &&
          (parsedToken.optionIndex !== undefined || parsedToken.customText !== undefined)
            ? { optionIndex: parsedToken.optionIndex, customText: parsedToken.customText }
            : input;
        if (
          claimedRequestId === input.requestId &&
          (claimedTarget !== input.target || !isSameEscalationDecision(claimedDecision, input))
        ) {
          throw new PierError('request_conflict', '该请求标识已用于不同的拍板参数。', 409);
        }
        let claimedOptionText: string;
        if (claimedDecision.customText !== undefined) {
          claimedOptionText = claimedDecision.customText;
        } else if (
          typeof claimedDecision.optionIndex === 'number' &&
          Array.isArray(delegation.escalation?.options)
        ) {
          claimedOptionText =
            delegation.escalation.options[claimedDecision.optionIndex]?.trim() ||
            decision.optionText;
        } else {
          claimedOptionText = decision.optionText;
        }
        return {
          kind: 'existing_claim' as const,
          alreadyResolved: false as const,
          delegation,
          claim: {
            requestId: claimedRequestId,
            target: claimedTarget,
            ...(claimedDecision.optionIndex !== undefined && {
              optionIndex: claimedDecision.optionIndex,
            }),
            ...(claimedDecision.customText !== undefined && {
              customText: claimedDecision.customText,
            }),
            optionText: claimedOptionText,
          },
        };
      }
      const claimToken = buildEscalationClaimToken({
        requestId: input.requestId,
        target: input.target,
        ...decision,
      });
      const claimRes = await tx.query(
        `UPDATE ${this.tables.delegations}
            SET escalation_claim_request_id = $1
          WHERE id = $2
            AND status = 'needs-human'
            AND escalation_revision = $3
            AND escalation_claim_request_id IS NULL`,
        [claimToken, id, input.escalationRevision],
      );
      if ((claimRes.rowCount ?? 0) !== 1) {
        throw new PierError(
          'escalation_resolve_in_progress',
          '已有拍板操作正在处理中，请勿重复提交。',
          409,
        );
      }
      return {
        kind: 'claimed' as const,
        alreadyResolved: false as const,
        delegation,
        optionText: decision.optionText,
      };
    });
  }

  async releaseEscalationClaim(
    id: string,
    escalationRevision: number,
    requestId: string,
    target: 'child' | 'supervisor',
    decision: { optionIndex?: number; customText?: string },
  ): Promise<void> {
    this.ensureOpen();
    const claimToken = buildEscalationClaimToken({ requestId, target, ...decision });
    await this.db.query(
      `UPDATE ${this.tables.delegations}
          SET escalation_claim_request_id = NULL
        WHERE id = $1 AND escalation_revision = $2 AND escalation_claim_request_id = $3`,
      [id, escalationRevision, claimToken],
    );
  }

  async completeEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      requestId: string;
      target: 'child' | 'supervisor';
      optionIndex?: number;
      customText?: string;
      optionText: string;
      childInput?: DelegationInput;
    },
  ): Promise<{ delegation: MatterDelegation; settled: boolean }> {
    this.ensureOpen();
    const claimToken = buildEscalationClaimToken({
      requestId: input.requestId,
      target: input.target,
      ...(input.customText !== undefined
        ? { customText: input.customText }
        : { optionIndex: input.optionIndex }),
    });
    const outcome = await this.db.transaction(async (tx) => {
      const rowRes = await tx.query<DelegationRow>(
        `SELECT * FROM ${this.tables.delegations} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const row = rowRes.rows[0];
      if (!row) throw new PierError('delegation_not_found', '未找到指定的托管任务。', 404);
      const current = mapDelegation(row);
      const sameDecision =
        input.customText !== undefined
          ? current.escalation?.resolvedOptionIndex === undefined &&
            current.escalation?.resolution === input.optionText
          : current.escalation?.resolvedOptionIndex === input.optionIndex;
      if (
        current.escalation?.resolvedRequestId === input.requestId &&
        current.escalationRevision === input.escalationRevision &&
        current.escalation.resolvedTarget === input.target &&
        sameDecision
      ) {
        return { delegation: current, settled: false };
      }
      const now = new Date().toISOString();
      const escalation: MatterEscalation = current.escalation
        ? {
            ...current.escalation,
            escalationRevision: input.escalationRevision,
            resolvedAt: now,
            resolution: input.optionText,
            resolvedRequestId: input.requestId,
            resolvedTarget: input.target,
            resolvedOptionIndex: input.optionIndex,
          }
        : {
            reason: current.lastSummary ?? '',
            raisedBy: 'system',
            raisedAt: now,
            escalationRevision: input.escalationRevision,
            resolvedAt: now,
            resolution: input.optionText,
            resolvedRequestId: input.requestId,
            resolvedTarget: input.target,
            resolvedOptionIndex: input.optionIndex,
          };
      const res = await tx.query<DelegationRow>(
        `UPDATE ${this.tables.delegations}
            SET status = 'active',
                auto_rounds = 0,
                pending_callback = FALSE, pending_since = NULL, callback_revision = callback_revision + 1, callback_json = NULL,
                stall_watchdog_json = $8,
                input_rev = input_rev + $7,
                last_summary = $1,
                escalation_json = $2,
                escalation_claim_request_id = NULL,
                updated_at = $3,
                completed_at = NULL
          WHERE id = $4
            AND status = 'needs-human'
            AND escalation_revision = $5
            AND escalation_claim_request_id = $6
         RETURNING *`,
        [
          `人工已拍板：${input.optionText}`,
          JSON.stringify(escalation),
          now,
          id,
          input.escalationRevision,
          claimToken,
          Number(Boolean(input.childInput)),
          JSON.stringify(advanceStallProgress(current.stallWatchdog, now, 'resumed')),
        ],
      );
      if (!res.rows[0]) {
        throw new PierError('escalation_already_resolved', '该升级项状态已变更。', 409);
      }
      await tx.query(
        `DELETE FROM ${this.tables.delegationInputs} WHERE delegation_id=$1 AND state!='dispatching'`,
        [id],
      );
      if (input.childInput) {
        await this.upsertDelegationInput(id, input.childInput, tx);
      }
      return { delegation: mapDelegation(res.rows[0]), settled: true };
    });
    if (outcome.settled) this.touch();
    return outcome;
  }

  async claimDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    requestId?: string,
  ): Promise<EscalationAlertClaimResult> {
    this.ensureOpen();
    return claimDelegationEscalationAlertPostgres(
      this.db,
      this.tables,
      id,
      escalationRevision,
      requestId,
    );
  }

  async markDelegationEscalationAlertDelivered(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): Promise<boolean> {
    this.ensureOpen();
    return markDelegationEscalationAlertDeliveredPostgres(
      this.db,
      this.tables,
      id,
      escalationRevision,
      requestId,
    );
  }

  async markDelegationEscalationAlertFailed(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): Promise<boolean> {
    this.ensureOpen();
    return markDelegationEscalationAlertFailedPostgres(
      this.db,
      this.tables,
      id,
      escalationRevision,
      requestId,
    );
  }

  async releaseDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    previousRevision: number | null,
    requestId?: string,
  ): Promise<void> {
    this.ensureOpen();
    await releaseDelegationEscalationAlertPostgres(
      this.db,
      this.tables,
      id,
      escalationRevision,
      previousRevision,
      requestId,
    );
  }

  async listUnalertedSystemEscalations(): Promise<MatterDelegation[]> {
    this.ensureOpen();
    return listUnalertedSystemEscalationsPostgres(this.db, this.tables);
  }

  async listClaimedEscalationAlerts(): Promise<MatterDelegation[]> {
    this.ensureOpen();
    return listClaimedEscalationAlertsPostgres(this.db, this.tables);
  }

  async deleteDelegation(id: string): Promise<boolean> {
    this.ensureOpen();
    const res = await this.db.query(`DELETE FROM ${this.tables.delegations} WHERE id = $1`, [id]);
    if ((res.rowCount ?? 0) > 0) {
      this.touch();
      return true;
    }
    return false;
  }

  async unassignSessionWithDetails(
    sessionId: string,
    options: { cancelDelegations?: boolean; matterId?: string } = {},
  ): Promise<{ unbound: boolean; matterId?: string; cancelledDelegations: MatterDelegation[] }> {
    this.ensureOpen();
    const cancelDelegations = options.cancelDelegations !== false;
    const binding = await this.getBinding(sessionId, options.matterId);
    if (!binding) {
      if (!options.matterId)
        await this.db.query(manualOverrideSQL(this.tables.intakes), [sessionId]);
      return { unbound: false, cancelledDelegations: [] };
    }
    const now = new Date().toISOString();
    const cancelledIds = await this.db.transaction(async (tx) => {
      const count = (
        await tx.query(`SELECT 1 FROM ${this.tables.sessions} WHERE session_id=$1 FOR UPDATE`, [
          sessionId,
        ])
      ).rows.length;
      if (!options.matterId) requireSingle(count);
      if (count === 1) await tx.query(manualOverrideSQL(this.tables.intakes), [sessionId]);
      else
        await tx.query(
          manualOverrideSQL(this.tables.intakes, 'session_id=$1 AND target_matter_id=$2'),
          [sessionId, binding.matterId],
        );
      const del = await tx.query(
        `DELETE FROM ${this.tables.sessions} WHERE session_id = $1 AND matter_id = $2`,
        [sessionId, binding.matterId],
      );
      if ((del.rowCount ?? 0) === 0) return null;
      if (count > 1) await tx.query(intakeSQL(this.tables).refocus, [sessionId, binding.matterId]);
      let ids: string[] = [];
      if (cancelDelegations) {
        const openRes = await tx.query<{
          id: string;
          child_session_id: string;
          last_summary: string | null;
        }>(
          `UPDATE ${this.tables.delegations}
              SET status = 'cancelled',
                  pending_callback = FALSE, pending_since = NULL, callback_revision = callback_revision + 1, callback_json = NULL,
                  close_reason = 'session_unassigned', rearm_meta_json = NULL,
                  escalation_claim_request_id = NULL,
                  last_summary = COALESCE(last_summary, $4),
                  updated_at = $1,
                  completed_at = COALESCE(completed_at, $1)
            WHERE matter_id = $2
              AND (child_session_id = $3 OR supervisor_session_id = $3)
              AND status NOT IN ('completed', 'cancelled')
           RETURNING id, child_session_id, last_summary`,
          [now, binding.matterId, sessionId, UNASSIGN_CANCEL_DEFAULT_SUMMARY],
        );
        ids = openRes.rows.map((r) => r.id);
        const summaryByChild = new Map<string, string>();
        for (const row of openRes.rows) {
          if (row.child_session_id === sessionId) continue;
          summaryByChild.set(
            row.child_session_id,
            row.last_summary?.trim() || UNASSIGN_CANCEL_DEFAULT_SUMMARY,
          );
        }
        for (const [childSessionId, summary] of summaryByChild) {
          await settleDelegationChildInPostgresTx(tx, this.tables, {
            matterId: binding.matterId,
            childSessionId,
            summary,
            now,
          });
        }
        await tx.query(
          `UPDATE ${this.tables.delegations}
              SET close_reason = 'session_unassigned',
                  rearm_meta_json = NULL,
                  callback_revision = callback_revision + 1,
                  updated_at = $1
            WHERE matter_id = $2
              AND (child_session_id = $3 OR supervisor_session_id = $3)
              AND status = 'completed'
              AND close_reason = 'auto_idle'`,
          [now, binding.matterId, sessionId],
        );
      }
      await tx.query(`UPDATE ${this.tables.matters} SET updated_at = $1 WHERE id = $2`, [
        now,
        binding.matterId,
      ]);
      return ids;
    });
    if (cancelledIds === null) return { unbound: false, cancelledDelegations: [] };
    this.touch();
    const cancelledDelegations: MatterDelegation[] = [];
    for (const id of cancelledIds) {
      const del = await this.getDelegation(id);
      if (del) cancelledDelegations.push(del);
    }
    return { unbound: true, matterId: binding.matterId, cancelledDelegations };
  }

  async unassignSession(
    sessionId: string,
    options?: { cancelDelegations?: boolean; matterId?: string },
  ): Promise<boolean> {
    return (await this.unassignSessionWithDetails(sessionId, options)).unbound;
  }
}
