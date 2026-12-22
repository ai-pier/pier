import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  defaultMatterContextMode,
  matterContextModes,
  matterLimits,
  matterSessionRoles,
  matterSessionWorkStates,
  matterStatuses,
  type AssignMatterSessionInput,
  type CreateMatterInput,
  type EffectiveMatterMemory,
  type InheritedMemoryGroup,
  type Matter,
  type MatterMemoryEntry,
  type MatterExperimentalSettings,
  type MatterPolicy,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
  type UpdateMatterInput,
  type UpdateMatterSessionIndexInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import {
  clampRounds,
  assertArchivable,
  parseExperimentalSettings,
  mergeExperimentalSettings,
  cleanDefaultPermissionMode,
  cleanOptional,
  cleanOptionalId,
  cleanRequired,
  cleanSessionTags,
  mapBinding,
  mapMatter,
} from './store-logic.ts';
import { PostgresMattersDelegationsBase } from './store-postgres-delegations.ts';
import {
  migrateMattersPostgresSchema,
  PostgresMatterMemoryStore,
} from './store-postgres-schema.ts';
import { handoverCoordinatorPostgres } from './store-handover.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type {
  BindingRow,
  MatterMemoryStoreLike,
  MatterRow,
  MattersStoreLike,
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

  async getMatter(id: string): Promise<Matter | undefined> {
    this.ensureOpen();
    const res = await this.db.query<MatterRow>(
      `SELECT * FROM ${this.tables.matters} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapMatter(res.rows[0]) : undefined;
  }

  async requireMatter(id: string): Promise<Matter> {
    const matter = await this.getMatter(id);
    if (!matter) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
    return matter;
  }

  async ancestorChain(matterId: string): Promise<Matter[]> {
    this.ensureOpen();
    const chain: Matter[] = [];
    const seen = new Set<string>([matterId]);
    let current = await this.getMatter(matterId);
    while (current?.parentId) {
      if (seen.has(current.parentId)) break;
      seen.add(current.parentId);
      const parent = await this.getMatter(current.parentId);
      if (!parent) break;
      chain.unshift(parent);
      current = parent;
    }
    return chain;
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

  private async assertValidParent(matterId: string | undefined, parentId: string | null) {
    if (parentId === null) return;
    if (matterId && parentId === matterId) {
      throw new PierError('matter_cycle', '事项不能把自己设为上级事项。', 409);
    }
    const parent = await this.requireMatter(parentId);
    const ancestors = await this.ancestorChain(parent.id);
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
    const title = cleanRequired(input.title, '事项标题', matterLimits.titleChars);
    const summary = cleanOptional(input.summary, '事项说明', matterLimits.summaryChars);
    const parentId = input.parentId ?? null;
    await this.assertValidParent(undefined, parentId);
    const ownerId = cleanOptionalId(input.ownerId, '事项所有者', 256) ?? null;
    const scopeKey = cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null;
    const defaultMaxAutoRounds = clampRounds(
      input.policy?.defaultMaxAutoRounds,
      matterLimits.defaultMaxAutoRounds,
    );
    const autoWakeSupervisors = input.policy?.autoWakeSupervisors ?? true;
    const defaultPermissionMode = cleanDefaultPermissionMode(
      input.policy?.defaultPermissionMode,
      undefined,
    );
    const id = randomUUID();
    const now = new Date().toISOString();
    const res = await this.db.query<MatterRow>(
      `INSERT INTO ${this.tables.matters} (
        id, parent_id, title, summary, status, owner_id, scope_key,
        default_max_auto_rounds, auto_wake_supervisors, default_permission_mode,
        created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11)
      RETURNING *`,
      [
        id,
        parentId,
        title,
        summary,
        ownerId,
        scopeKey,
        defaultMaxAutoRounds,
        autoWakeSupervisors,
        defaultPermissionMode ?? null,
        now,
        now,
      ],
    );
    this.touch();
    return mapMatter(res.rows[0]);
  }

  async getExperimentalSettings() {
    this.ensureOpen();
    const { rows } = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key = 'experimental_settings'`,
    );
    return parseExperimentalSettings(rows[0]?.value);
  }

  async updateExperimentalSettings(patch: Partial<MatterExperimentalSettings>) {
    this.ensureOpen();
    const settings = await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.tables.settings}(key,value) VALUES ('experimental_settings',$1)
        ON CONFLICT(key) DO NOTHING`,
        [JSON.stringify(parseExperimentalSettings())],
      );
      const { rows } = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.settings} WHERE key = 'experimental_settings' FOR UPDATE`,
      );
      const merged = mergeExperimentalSettings(parseExperimentalSettings(rows[0].value), patch);
      await tx.query(
        `UPDATE ${this.tables.settings} SET value=$1 WHERE key='experimental_settings'`,
        [JSON.stringify(merged)],
      );
      return merged;
    });
    this.touch();
    return settings;
  }

  async updateMatter(id: string, input: UpdateMatterInput): Promise<Matter> {
    this.ensureOpen();
    if (input.parentId !== undefined && input.parentId !== (await this.requireMatter(id)).parentId)
      await this.assertValidParent(id, input.parentId);
    const updated = await this.db.transaction(async (tx) => {
      const { rows } = await tx.query<MatterRow>(
        `SELECT * FROM ${this.tables.matters} WHERE id=$1 FOR UPDATE`,
        [id],
      );
      if (!rows[0]) throw new PierError('matter_not_found', '未找到指定的事项分组。', 404);
      const current = mapMatter(rows[0]);
      if (current.status !== 'archived' && input.status === 'archived') {
        const open = await tx.query(
          `SELECT 1 FROM ${this.tables.delegations}
        WHERE matter_id=$1 AND status NOT IN ('completed','cancelled') LIMIT 1`,
          [id],
        );
        assertArchivable(open.rows.length > 0);
      }
      const title =
        input.title !== undefined
          ? cleanRequired(input.title, '事项标题', matterLimits.titleChars)
          : current.title;
      const summary =
        input.summary !== undefined
          ? cleanOptional(input.summary, '事项说明', matterLimits.summaryChars)
          : current.summary;
      const parentId = input.parentId !== undefined ? input.parentId : current.parentId;
      const status = input.status ?? current.status;
      if (!matterStatuses.includes(status)) {
        throw new PierError('invalid_request', '事项状态无效。', 400);
      }
      const scopeKey =
        input.scopeKey !== undefined
          ? (cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null)
          : (current.scopeKey ?? null);
      const defaultPermissionMode = cleanDefaultPermissionMode(
        input.policy?.defaultPermissionMode,
        current.policy.defaultPermissionMode,
      );
      const policy: MatterPolicy = {
        defaultMaxAutoRounds: clampRounds(
          input.policy?.defaultMaxAutoRounds,
          current.policy.defaultMaxAutoRounds,
        ),
        autoWakeSupervisors:
          input.policy?.autoWakeSupervisors ?? current.policy.autoWakeSupervisors,
        ...(defaultPermissionMode && { defaultPermissionMode }),
      };
      const now = new Date().toISOString();
      const res = await tx.query<MatterRow>(
        `UPDATE ${this.tables.matters}
          SET parent_id = $1, title = $2, summary = $3, status = $4, scope_key = $5,
              default_max_auto_rounds = $6, auto_wake_supervisors = $7,
              default_permission_mode = $8, updated_at = $9
        WHERE id = $10
       RETURNING *`,
        [
          parentId,
          title,
          summary,
          status,
          scopeKey,
          policy.defaultMaxAutoRounds,
          policy.autoWakeSupervisors,
          policy.defaultPermissionMode ?? null,
          now,
          id,
        ],
      );
      return mapMatter(res.rows[0]);
    });
    this.touch();
    return updated;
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
    await this.requireMatter(matterId);
    const sessionId = cleanRequired(input.sessionId, '会话 ID', 200);
    const prevRes = await this.db.query<BindingRow>(
      `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1`,
      [sessionId],
    );
    const prevRow = prevRes.rows[0];
    const existing = prevRow ? mapBinding(prevRow) : undefined;
    const role = input.role ?? (existing?.matterId === matterId ? existing.role : 'member');
    const contextMode = input.contextMode ?? defaultMatterContextMode(role);
    if (!matterSessionRoles.includes(role)) {
      throw new PierError('invalid_request', '会话角色无效。', 400);
    }
    if (!matterContextModes.includes(contextMode)) {
      throw new PierError('invalid_request', '上下文协作模式无效。', 400);
    }
    const now = new Date().toISOString();
    const joinedAt = existing?.matterId === matterId ? existing.joinedAt : now;
    const expectedSig = `${matterId}:${role}`;
    const keepIntro =
      contextMode === 'collaborate' && prevRow?.introduced_signature === expectedSig;
    const introducedSignature = keepIntro ? prevRow.introduced_signature : null;
    const introducedRequestId = keepIntro ? prevRow.introduced_request_id : null;
    const handedOverTo =
      role === 'coordinator' || existing?.matterId !== matterId
        ? null
        : (prevRow?.handed_over_to ?? null);
    const saved = await this.db.transaction(async (tx) => {
      const res = await tx.query<BindingRow>(
        `INSERT INTO ${this.tables.sessions} (
           session_id, matter_id, role, context_mode, introduced_signature,
           introduced_request_id, handed_over_to, joined_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (session_id) DO UPDATE SET
           matter_id = EXCLUDED.matter_id,
           role = EXCLUDED.role,
           context_mode = EXCLUDED.context_mode,
           introduced_signature = EXCLUDED.introduced_signature,
           introduced_request_id = EXCLUDED.introduced_request_id,
           handed_over_to = EXCLUDED.handed_over_to,
           joined_at = EXCLUDED.joined_at,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          sessionId,
          matterId,
          role,
          contextMode,
          introducedSignature,
          introducedRequestId,
          handedOverTo,
          joinedAt,
          now,
        ],
      );
      await tx.query(`UPDATE ${this.tables.matters} SET updated_at = $1 WHERE id = $2`, [
        now,
        matterId,
      ]);
      return res.rows[0];
    });
    this.touch();
    return mapBinding(saved);
  }

  async updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): Promise<MatterSessionBinding> {
    this.ensureOpen();
    const binding = await this.getBinding(sessionId);
    if (!binding) throw new PierError('matter_session_not_found', '会话尚未归入事项。', 404);
    const workState = input.workState === undefined ? binding.workState : input.workState;
    if (!matterSessionWorkStates.includes(workState)) {
      throw new PierError('invalid_request', '会话工作状态无效。', 400);
    }
    const summary =
      input.summary === undefined
        ? binding.summary
        : cleanOptional(input.summary ?? undefined, '会话摘要', matterLimits.sessionSummaryChars);
    const indexedBy =
      input.indexedBy === undefined
        ? binding.indexedBy
        : cleanRequired(input.indexedBy, '索引更新者', 200);
    const watermark =
      input.indexedSessionUpdatedAt === undefined
        ? binding.indexedSessionUpdatedAt
        : cleanRequired(input.indexedSessionUpdatedAt, '会话更新时间', 100);
    const tags = input.tags !== undefined ? cleanSessionTags(input.tags) : binding.tags;
    const now = new Date().toISOString();
    const res = await this.db.query<BindingRow>(
      `UPDATE ${this.tables.sessions}
          SET summary = $1, tags_json = $2, work_state = $3,
              indexed_session_updated_at = $4, indexed_at = $5, indexed_by = $6, updated_at = $7
        WHERE session_id = $8
       RETURNING *`,
      [
        summary || null,
        tags ? JSON.stringify(tags) : null,
        workState,
        (summary && watermark) || null,
        now,
        indexedBy ?? null,
        now,
        sessionId,
      ],
    );
    this.touch();
    return mapBinding(res.rows[0]);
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
  ): Promise<{ signature?: string; requestId?: string }> {
    this.ensureOpen();
    const res = await this.db.query<{
      introduced_signature: string | null;
      introduced_request_id: string | null;
    }>(
      `SELECT introduced_signature, introduced_request_id
         FROM ${this.tables.sessions}
        WHERE session_id = $1`,
      [sessionId],
    );
    const row = res.rows[0];
    return {
      ...(row?.introduced_signature && { signature: row.introduced_signature }),
      ...(row?.introduced_request_id && { requestId: row.introduced_request_id }),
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
          SET introduced_signature = $1, introduced_request_id = $2, updated_at = $3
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
