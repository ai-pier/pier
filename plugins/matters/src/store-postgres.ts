import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  matterLimits,
  type AssignMatterSessionInput,
  type CreateMatterInput,
  type EffectiveMatterMemory,
  type InheritedMemoryGroup,
  type Matter,
  type MatterMemoryEntry,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
  type UpdateMatterInput,
  type UpdateMatterSessionIndexInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import { mapBinding, mapMatter } from './store-logic.ts';
import {
  assignSessionPostgres,
  mutateContextPackPostgres,
  prepareCreateMatterValues,
  prepareSessionIndexUpdateValues,
  prepareUpdateMatterValues,
} from './store-context-packs.ts';
import { PostgresMattersDelegationsBase } from './store-postgres-delegations.ts';
import {
  migrateMattersPostgresSchema,
  PostgresMatterMemoryStore,
} from './store-postgres-schema.ts';
import { handoverCoordinatorPostgres } from './store-handover.ts';
import {
  assignSessionIfEligiblePostgres,
  claimHabitLearningPostgres,
  findHabitLearningBySessionPostgres,
  findMatterBySourceGroupPostgres,
  findOrCreateMatterBySourceGroupPostgres,
  getHabitLearningPostgres,
  markHabitLearningRunningPostgres,
  settleHabitLearningPostgres,
} from './store-native-groups.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type {
  AtomicAssignSessionResult,
  BindingRow,
  MatterHabitLearningRecord,
  MatterMemoryStoreLike,
  MatterRow,
  MattersStoreLike,
  SourceGroupScope,
} from './store-types.ts';

export { PostgresMatterMemoryStore } from './store-postgres-schema.ts';

export class PostgresMattersStore
  extends PostgresMattersDelegationsBase
  implements MattersStoreLike
{
  readonly memory: MatterMemoryStoreLike;

  constructor(db: PluginPostgresDatabaseContext, customMemoryStore?: MatterMemoryStoreLike) {
    super(db);
    this.memory = customMemoryStore ?? new PostgresMatterMemoryStore(db, this.tables);
  }

  async init(): Promise<void> {
    if (this.closed) {
      throw new PierError('matters_store_closed', 'Matters store is already closed.', 500);
    }
    if (this.initialized) return;
    this.grantSigningKey = await migrateMattersPostgresSchema(this.db, this.tables);
    this.initialized = true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async listMatters(options?: {
    parentId?: string | null;
    includeArchived?: boolean;
  }): Promise<Matter[]> {
    this.ensureOpen();
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options?.parentId !== undefined) {
      if (options.parentId === null) clauses.push('parent_id IS NULL');
      else {
        params.push(options.parentId);
        clauses.push(`parent_id = $${params.length}`);
      }
    }
    if (!options?.includeArchived) {
      clauses.push(`status = 'active'`);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<MatterRow>(
      `SELECT * FROM ${this.tables.matters}${where} ORDER BY updated_at DESC, created_at ASC`,
      params,
    );
    return res.rows.map(mapMatter);
  }

  private async getMatterWith(exec: PluginSqlExecutor, id: string): Promise<Matter | undefined> {
    const res = await exec.query<MatterRow>(`SELECT * FROM ${this.tables.matters} WHERE id = $1`, [
      id,
    ]);
    return res.rows[0] ? mapMatter(res.rows[0]) : undefined;
  }

  async getMatter(id: string): Promise<Matter | undefined> {
    this.ensureOpen();
    return this.getMatterWith(this.db, id);
  }

  async findMatterBySourceGroupKey(
    sourceGroupKey: string,
    scope?: SourceGroupScope,
  ): Promise<Matter | undefined> {
    this.ensureOpen();
    return findMatterBySourceGroupPostgres(this.db, this.tables, sourceGroupKey, scope);
  }

  async findOrCreateMatterBySourceGroup(
    input: CreateMatterInput & { sourceGroupKey: string },
  ): Promise<{ matter: Matter; created: boolean }> {
    this.ensureOpen();
    const res = await findOrCreateMatterBySourceGroupPostgres(this.db, this.tables, input);
    if (res.created) this.touch();
    return res;
  }

  async assignSessionIfEligible(
    matterId: string,
    input: AssignMatterSessionInput & { reassign?: boolean; expectedPreviousMatterId?: string },
  ): Promise<AtomicAssignSessionResult> {
    this.ensureOpen();
    const res = await assignSessionIfEligiblePostgres(this.db, this.tables, matterId, input);
    if (res.status === 'assigned') this.touch();
    return res;
  }

  async getHabitLearningState(matterId: string): Promise<MatterHabitLearningRecord | undefined> {
    this.ensureOpen();
    return getHabitLearningPostgres(this.db, this.tables, matterId);
  }

  async findHabitLearningBySessionId(
    sessionId: string,
  ): Promise<MatterHabitLearningRecord | undefined> {
    this.ensureOpen();
    return findHabitLearningBySessionPostgres(this.db, this.tables, sessionId);
  }

  async claimHabitLearning(
    matterId: string,
    input: { operationId: string; nowIso: string; staleStartingMs: number },
  ) {
    this.ensureOpen();
    return claimHabitLearningPostgres(this.db, this.tables, matterId, input);
  }

  async markHabitLearningRunning(
    matterId: string,
    operationId: string,
    sessionId: string,
    nowIso: string,
  ): Promise<boolean> {
    this.ensureOpen();
    return markHabitLearningRunningPostgres(
      this.db,
      this.tables,
      matterId,
      operationId,
      sessionId,
      nowIso,
    );
  }

  async settleHabitLearning(
    matterId: string,
    operationId: string,
    status: 'completed' | 'failed',
    nowIso: string,
    errorMessage?: string,
    expectedStatus?: 'starting' | 'running',
  ): Promise<boolean> {
    this.ensureOpen();
    return settleHabitLearningPostgres(
      this.db,
      this.tables,
      matterId,
      operationId,
      status,
      nowIso,
      errorMessage,
      expectedStatus,
    );
  }

  async requireMatter(id: string): Promise<Matter> {
    const matter = await this.getMatter(id);
    if (!matter) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    return matter;
  }

  private async ancestorChainWith(exec: PluginSqlExecutor, matterId: string): Promise<Matter[]> {
    const chain: Matter[] = [];
    const seen = new Set<string>([matterId]);
    let current = await this.getMatterWith(exec, matterId);
    while (current?.parentId) {
      if (seen.has(current.parentId)) break;
      seen.add(current.parentId);
      const parent = await this.getMatterWith(exec, current.parentId);
      if (!parent) break;
      chain.unshift(parent);
      current = parent;
    }
    return chain;
  }

  async ancestorChain(matterId: string): Promise<Matter[]> {
    this.ensureOpen();
    return this.ancestorChainWith(this.db, matterId);
  }

  async subtreeIds(matterId: string): Promise<Set<string>> {
    this.ensureOpen();
    const result = new Set<string>([matterId]);
    const queue = [matterId];
    while (queue.length) {
      const next = queue.shift()!;
      const res = await this.db.query<{ id: string }>(
        `SELECT id FROM ${this.tables.matters} WHERE parent_id = $1`,
        [next],
      );
      for (const row of res.rows) {
        if (!result.has(row.id)) {
          result.add(row.id);
          queue.push(row.id);
        }
      }
    }
    return result;
  }

  private async assertValidParent(
    matterId: string | undefined,
    parentId: string | null,
    exec: PluginSqlExecutor = this.db,
  ) {
    if (parentId === null) return;
    if (matterId && parentId === matterId) {
      throw new PierError('matter_cycle', '事项不能把自己设为上级事项。', 409);
    }
    const parent = await this.getMatterWith(exec, parentId);
    if (!parent) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    const ancestors = await this.ancestorChainWith(exec, parent.id);
    if (matterId && ancestors.some((a) => a.id === matterId)) {
      throw new PierError('matter_cycle', '不能将事项移动到自身的子事项下。', 409);
    }
    if (ancestors.length + 1 >= matterLimits.maxDepth) {
      throw new PierError(
        'matter_depth_limit',
        `事项嵌套层级不能超过 ${matterLimits.maxDepth} 层。`,
        400,
      );
    }
  }

  async createMatter(input: CreateMatterInput): Promise<Matter> {
    this.ensureOpen();
    const v = prepareCreateMatterValues(input);
    await this.assertValidParent(undefined, v.parentId);
    const id = randomUUID();
    const now = new Date().toISOString();
    const res = await this.db.query<MatterRow>(
      `INSERT INTO ${this.tables.matters} (
        id, parent_id, title, summary, status, owner_id, scope_key, source_group_key,
        default_max_auto_rounds, auto_wake_supervisors, default_permission_mode,
        callback_batch_window_ms, context_packs_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING *`,
      [
        id,
        v.parentId,
        v.title,
        v.summary,
        v.ownerId,
        v.scopeKey,
        v.sourceGroupKey,
        v.defaultMaxAutoRounds,
        v.autoWakeSupervisors,
        v.defaultPermissionMode,
        v.callbackBatchWindowMs,
        v.contextPacksJson,
        now,
        now,
      ],
    );
    this.touch();
    return mapMatter(res.rows[0]);
  }

  async updateMatter(id: string, input: UpdateMatterInput): Promise<Matter> {
    this.ensureOpen();
    const row = await this.db.transaction(async (tx) => {
      const curRes = await tx.query<MatterRow>(
        `SELECT * FROM ${this.tables.matters} WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!curRes.rows[0]) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      const current = mapMatter(curRes.rows[0]);
      const v = prepareUpdateMatterValues(current, input);
      if (v.parentId !== current.parentId) {
        await this.assertValidParent(id, v.parentId, tx);
      }
      const now = new Date().toISOString();
      const res = await tx.query<MatterRow>(
        `UPDATE ${this.tables.matters}
            SET parent_id = $1, title = $2, summary = $3, status = $4, scope_key = $5,
                default_max_auto_rounds = $6, auto_wake_supervisors = $7,
                default_permission_mode = $8, callback_batch_window_ms = $9,
                context_packs_json = $10, updated_at = $11
          WHERE id = $12
         RETURNING *`,
        [
          v.parentId,
          v.title,
          v.summary,
          v.status,
          v.scopeKey,
          v.policy.defaultMaxAutoRounds,
          v.policy.autoWakeSupervisors,
          v.policy.defaultPermissionMode ?? null,
          v.callbackBatchWindowMs,
          v.contextPacksJson,
          now,
          id,
        ],
      );
      return res.rows[0];
    });
    this.touch();
    return mapMatter(row);
  }

  async upsertContextPack(matterId: string, rawRole: string, rawContent: string): Promise<Matter> {
    this.ensureOpen();
    const { matter } = await mutateContextPackPostgres(
      this.db,
      this.tables,
      matterId,
      rawRole,
      rawContent,
    );
    this.touch();
    return matter;
  }

  async deleteContextPack(
    matterId: string,
    rawRole: string,
  ): Promise<{ matter: Matter; deleted: boolean }> {
    this.ensureOpen();
    const { matter, existed } = await mutateContextPackPostgres(
      this.db,
      this.tables,
      matterId,
      rawRole,
      null,
    );
    if (existed) this.touch();
    return { matter, deleted: existed };
  }

  async deleteMatter(id: string): Promise<boolean> {
    this.ensureOpen();
    const current = await this.getMatter(id);
    if (!current) return false;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE ${this.tables.matters} SET parent_id = $1, updated_at = $2 WHERE parent_id = $3`,
        [current.parentId, new Date().toISOString(), id],
      );
      await tx.query(`DELETE FROM ${this.tables.matters} WHERE id = $1`, [id]);
    });
    this.touch();
    return true;
  }

  async getBinding(sessionId: string): Promise<MatterSessionBinding | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BindingRow>(
      `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1`,
      [sessionId],
    );
    return res.rows[0] ? mapBinding(res.rows[0]) : undefined;
  }

  async listBindings(matterId?: string): Promise<MatterSessionBinding[]> {
    this.ensureOpen();
    const res = matterId
      ? await this.db.query<BindingRow>(
          `SELECT * FROM ${this.tables.sessions} WHERE matter_id = $1 ORDER BY role DESC, updated_at DESC`,
          [matterId],
        )
      : await this.db.query<BindingRow>(
          `SELECT * FROM ${this.tables.sessions} ORDER BY updated_at DESC`,
        );
    return res.rows.map(mapBinding);
  }

  async assignSession(
    matterId: string,
    input: AssignMatterSessionInput,
  ): Promise<MatterSessionBinding> {
    this.ensureOpen();
    const binding = await assignSessionPostgres(this.db, this.tables, matterId, input);
    this.touch();
    return binding;
  }

  async updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): Promise<MatterSessionBinding> {
    this.ensureOpen();
    const row = await this.db.transaction(async (tx) => {
      const curRes = await tx.query<BindingRow>(
        `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1 FOR UPDATE`,
        [sessionId],
      );
      if (!curRes.rows[0]) {
        throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
      }
      const binding = mapBinding(curRes.rows[0]);
      if (input.expectedMatterId && binding.matterId !== input.expectedMatterId) {
        throw new PierError('matter_session_changed', '会话所属事项已变更，请刷新后重试。', 409);
      }
      const v = prepareSessionIndexUpdateValues(binding, input);
      const now = new Date().toISOString();
      const res = await tx.query<BindingRow>(
        `UPDATE ${this.tables.sessions}
            SET summary = $1, tags_json = $2, receipt_json = $3, work_state = $4,
                indexed_session_updated_at = $5, indexed_at = $6, indexed_by = $7, updated_at = $8
          WHERE session_id = $9
         RETURNING *`,
        [
          v.summary,
          v.tagsJson,
          v.receiptJson,
          v.workState,
          v.watermark,
          now,
          v.indexedBy,
          now,
          sessionId,
        ],
      );
      if (input.receipt !== undefined) {
        if (v.delegationId) {
          const delRes = await tx.query(
            `UPDATE ${this.tables.delegations}
                SET receipt_json = $1, updated_at = $2
              WHERE id = $3 AND matter_id = $4 AND child_session_id = $5
                AND status NOT IN ('completed', 'cancelled')`,
            [v.receiptJson, now, v.delegationId, binding.matterId, sessionId],
          );
          if ((delRes.rowCount ?? 0) !== 1) {
            throw new PierError(
              'invalid_request',
              '指定的托管单不属于当前事项内该会话的未终态托管单。',
              400,
            );
          }
        } else {
          await tx.query(
            `UPDATE ${this.tables.delegations}
                SET receipt_json = $1, updated_at = $2
              WHERE id = (
                SELECT id FROM ${this.tables.delegations}
                 WHERE matter_id = $3 AND child_session_id = $4
                   AND status NOT IN ('completed', 'cancelled')
                 ORDER BY updated_at DESC, created_at DESC
                 LIMIT 1
              )`,
            [v.receiptJson, now, binding.matterId, sessionId],
          );
        }
      }
      return res.rows[0];
    });
    this.touch();
    return mapBinding(row);
  }

  async recordSessionDigest(sessionId: string, digest: string): Promise<void> {
    this.ensureOpen();
    const res = await this.db.query(
      `UPDATE ${this.tables.sessions} SET last_digest = $1, updated_at = $2 WHERE session_id = $3`,
      [digest.slice(0, matterLimits.sessionDigestChars), new Date().toISOString(), sessionId],
    );
    if (res.rowCount) this.touch();
  }

  async recordSessionReply(sessionId: string, replyAt: string, preview: string): Promise<boolean> {
    this.ensureOpen();
    const existing = await this.getBinding(sessionId);
    if (!existing) return false;
    const cleanAt = replyAt.trim();
    const cleanPreview = preview.trim().slice(0, matterLimits.replyPreviewChars);
    if (!cleanAt || !cleanPreview) return false;
    if (existing.lastReplyAt) {
      const cmp = compareMatterTimestamps(cleanAt, existing.lastReplyAt);
      if (cmp < 0) return false;
      if (cmp === 0 && existing.lastReplyPreview === cleanPreview) return false;
    }
    const res = await this.db.query(
      `UPDATE ${this.tables.sessions}
          SET last_reply_at = $1, last_reply_preview = $2, updated_at = $3
        WHERE session_id = $4`,
      [cleanAt, cleanPreview, new Date().toISOString(), sessionId],
    );
    if ((res.rowCount ?? 0) > 0) {
      this.touch();
      return true;
    }
    return false;
  }

  async getIntroductionState(
    sessionId: string,
  ): Promise<{ signature?: string; requestId?: string; pendingHintAddon?: string }> {
    this.ensureOpen();
    const res = await this.db.query<{
      introduced_signature: string | null;
      introduced_request_id: string | null;
      pending_hint_addon: string | null;
    }>(
      `SELECT introduced_signature, introduced_request_id, pending_hint_addon
         FROM ${this.tables.sessions}
        WHERE session_id = $1`,
      [sessionId],
    );
    const row = res.rows[0];
    return {
      ...(row?.introduced_signature && { signature: row.introduced_signature }),
      ...(row?.introduced_request_id && { requestId: row.introduced_request_id }),
      ...(row?.pending_hint_addon && { pendingHintAddon: row.pending_hint_addon }),
    };
  }

  async markSessionIntroduced(
    sessionId: string,
    signature: string,
    requestId: string,
  ): Promise<void> {
    this.ensureOpen();
    const res = await this.db.query(
      `UPDATE ${this.tables.sessions}
          SET introduced_signature = $1, introduced_request_id = $2, pending_hint_addon = NULL, updated_at = $3
        WHERE session_id = $4`,
      [signature, requestId, new Date().toISOString(), sessionId],
    );
    if ((res.rowCount ?? 0) > 0) this.touch();
  }

  async effectiveMemory(matterId: string): Promise<EffectiveMatterMemory> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const ancestors = await this.ancestorChain(matterId);
    const inherited: InheritedMemoryGroup[] = [];
    for (let idx = 0; idx < ancestors.length; idx++) {
      const ancestor = ancestors[idx];
      const entries = await this.memory.list(ancestor.id);
      if (entries.length > 0) {
        inherited.push({
          matterId: ancestor.id,
          matterTitle: ancestor.title,
          depth: idx,
          entries,
        });
      }
    }
    return {
      matterId,
      ancestors: inherited,
      own: await this.memory.list(matterId),
    };
  }

  async upsertMemory(matterId: string, input: UpsertMatterMemoryInput): Promise<MatterMemoryEntry> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const entry = await this.memory.upsert(matterId, input);
    await this.db.query(`UPDATE ${this.tables.matters} SET updated_at = $1 WHERE id = $2`, [
      new Date().toISOString(),
      matterId,
    ]);
    this.touch();
    return entry;
  }

  async removeMemory(matterId: string, key: string): Promise<boolean> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const removed = await this.memory.remove(matterId, key);
    if (removed) {
      await this.db.query(`UPDATE ${this.tables.matters} SET updated_at = $1 WHERE id = $2`, [
        new Date().toISOString(),
        matterId,
      ]);
      this.touch();
    }
    return removed;
  }

  async workspaceSnapshot(): Promise<MatterWorkspaceSnapshot> {
    this.ensureOpen();
    return {
      enabled: true,
      revision: this.rev,
      matters: await this.listMatters({ includeArchived: true }),
      bindings: await this.listBindings(),
      delegations: await this.listDelegations(),
      memoryCounts: await this.memory.countByMatter(),
    };
  }

  async handoverCoordinator(
    matterId: string,
    input: StoreHandoverCoordinatorInput,
  ): Promise<StoreHandoverCoordinatorResult> {
    this.ensureOpen();
    const result = await handoverCoordinatorPostgres(this.db, this.tables, matterId, input);
    if (!result.alreadySoleCoordinator) this.touch();
    for (const supervisor of result.releasedSupervisors) {
      this.callbackReleases.committed(supervisor);
    }
    return result;
  }
}
