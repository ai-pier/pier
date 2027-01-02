import { assertPresetVersion, parseLibrary, type PresetWrite } from './preset-store.ts';
import { loadSettlementInputsPostgres } from './store-delegation-settlement.ts';
import { readTopologySnapshotPostgres, type MatterTopologySnapshot } from './store-topology.ts';
import {
  intakeSQL,
  coordinatorValues,
  readCoordinator,
  requireSingle,
  type CoordinatorState,
  manualOverrideSQL,
  mapIntake,
  mapRoot,
  mapRootBinding,
  requireUndoable,
  stale,
  intakeValues,
  undone,
} from './store-intake.ts';
import type { IntakePlacement, ProgressCommit, ProgressCheckpoint } from './store-types.ts';
import type { MatterIntakeRecord } from './model.ts';
import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import {
  getBootstrapOperationPostgres,
  upsertBootstrapOperationPostgres,
} from './store-bootstrap-ops.ts';
import {
  listPendingSessionGroupSyncsPostgres,
  markSessionGroupSyncCompletedPostgres,
  recordPendingSessionGroupSyncPostgres,
} from './store-session-group-sync.ts';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  compareMatterTimestamps,
  progressMemoryKey,
  matterLimits,
  type AssignMatterSessionInput,
  type CreateMatterInput,
  type EffectiveMatterMemory,
  type InheritedMemoryGroup,
  type Matter,
  type MatterMemoryEntry,
  type MatterSettings,
  type MatterSessionBinding,
  type MatterWorkspaceSnapshot,
  type UpdateMatterInput,
  type UpdateMatterSessionIndexInput,
  type CreateMatterMemoryInput,
  type UpsertMatterMemoryInput,
} from './model.ts';
import {
  assertArchivable,
  parseSettings,
  mergeSettings,
  mapBinding,
  mapMatter,
} from './store-logic.ts';
import { MATTER_FIXED_ORDER_SQL, reorderMattersPostgres } from './store-order.ts';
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
import { callbackAttempt } from './callback-attempt.ts';
import { handoverCoordinatorPostgres } from './store-handover.ts';
import {
  deleteMatterIfUnusedPostgres,
  type AtomicUndoDeleteGuard,
  type AtomicUndoDeleteResult,
} from './store-undo-delete.ts';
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
import {
  claimDirectoryCallPostgres,
  countRecentPairSentCallsPostgres,
  createExternalCoordinatorPostgres,
  deleteExternalCoordinatorPostgres,
  getDirectoryCallByRequestIdPostgres,
  getDirectoryCallClaimPostgres,
  getExternalCoordinatorPostgres,
  listDirectoryCallsPostgres,
  listExternalCoordinatorsPostgres,
  recordDirectoryCallAndSettleClaimPostgres,
  recordDirectoryCallPostgres,
  releaseDirectoryCallClaimPostgres,
  takeoverDirectoryCallClaimPostgres,
  updateDirectoryCallClaimProgressPostgres,
  updateExternalCoordinatorPostgres,
} from './store-directory.ts';
import {
  getEventCursorPostgres,
  saveEventCursorPostgres,
  type MatterEventCursor,
} from './store-event-cursor.ts';
import {
  countActiveGlobalMemoriesPostgres,
  deleteGlobalMemoryPostgres,
  getGlobalMemoryPostgres,
  getGlobalMemoryRevisionPostgres,
  getSessionGlobalMemorySyncPostgres,
  listGlobalMemoriesPostgres,
  listGlobalMemoryChangesSincePostgres,
  listSessionGlobalMemorySyncPostgres,
  markSessionGlobalMemorySeenPostgres,
  upsertGlobalMemoryPostgres,
} from './store-global-memory.ts';
import { loadCompactDelegationsPostgres } from './store-compact-snapshot.ts';
import type {
  GlobalMemoryEntry,
  GlobalMemorySyncState,
  ListGlobalMemoriesFilter,
  UpsertGlobalMemoryInput,
} from './global-memory-model.ts';
import type {
  CreateExternalCoordinatorInput,
  DirectoryCallAudit,
  ExternalCoordinatorEntry,
  ListDirectoryCallsFilter,
  ListExternalCoordinatorsFilter,
  RecordDirectoryCallInput,
  UpdateExternalCoordinatorInput,
} from './directory-model.ts';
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
  private readonly hasCustomMemoryStore: boolean;

  constructor(db: PluginPostgresDatabaseContext, customMemoryStore?: MatterMemoryStoreLike) {
    super(db);
    this.hasCustomMemoryStore = customMemoryStore !== undefined;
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

  private readonly sql = intakeSQL(this.tables);

  async listIntakeMembers(matterId: string) {
    const { rows } = await this.db.query<BindingRow>(this.sql.members, [matterId]);
    return rows.map(mapBinding);
  }
  async listProjectRoots(matterId: string) {
    return (await this.db.query(this.sql.roots, [matterId])).rows.map(mapRoot);
  }
  async listRootBindingsByRootKey(rootKey: string) {
    return (await this.db.query(this.sql.bindings, [rootKey])).rows.map(mapRootBinding);
  }
  private async putRoot(
    tx: PluginSqlExecutor,
    matterId: string,
    rootKey: string,
    displayPath: string,
    requestId?: string,
  ) {
    const { rows } = await tx.query(this.sql.addRoot, [
      matterId,
      rootKey,
      displayPath,
      new Date().toISOString(),
      requestId ?? null,
    ]);
    if (requestId) await tx.query(this.sql.link, [requestId, matterId, rootKey]);
    return mapRoot(rows[0]);
  }
  async addProjectRoot(matterId: string, rootKey: string, displayPath: string, requestId?: string) {
    const root = await this.db.transaction((tx) =>
      this.putRoot(tx, matterId, rootKey, displayPath, requestId),
    );
    this.touch();
    return root;
  }
  async removeProjectRoot(matterId: string, rootKey: string) {
    const result = await this.db.transaction(async (tx) => {
      const removed = await tx.query(this.sql.removeRoot, [matterId, rootKey]);
      await tx.query(`DELETE FROM ${this.tables.intakeRoots} WHERE matter_id=$1 AND root_key=$2`, [
        matterId,
        rootKey,
      ]);
      return Boolean(removed.rowCount);
    });
    this.touch();
    return result;
  }
  async getIntake(requestId: string): Promise<MatterIntakeRecord | undefined> {
    const { rows } = await this.db.query(
      `SELECT * FROM ${this.tables.intakes} WHERE request_id=$1`,
      [requestId],
    );
    return rows[0] && mapIntake(rows[0]);
  }
  async getCoordinator(ref: string) {
    return readCoordinator((await this.db.query(this.sql.coordinator, [ref])).rows[0]);
  }
  coordinatorRevision = 0;
  async putCoordinator(state: CoordinatorState) {
    await this.db.query(this.sql.putCoordinator, coordinatorValues(state));
    this.coordinatorRevision++;
  }
  async unboundCoordinators() {
    return (await this.db.query(this.sql.unbound)).rows.map((row) => readCoordinator(row)!);
  }
  async claimedCoordinators() {
    return (await this.db.query(this.sql.claimed)).rows.map((row) => readCoordinator(row)!);
  }
  async sessionIntakes(sessionId: string, pendingOnly = false) {
    return (
      await this.db.query(pendingOnly ? this.sql.activePending : this.sql.sessionIntakes, [
        sessionId,
      ])
    ).rows.map(mapIntake);
  }
  async getSessionIntake(sessionId: string): Promise<MatterIntakeRecord | undefined> {
    const { rows } = await this.db.query(this.sql.sessionIntakes + ' LIMIT 1', [sessionId]);
    return rows[0] && mapIntake(rows[0]);
  }
  async listActiveIntakes() {
    return (await this.db.query(this.sql.active)).rows.map(mapIntake);
  }
  async removeEmptyIntake(requestId: string, updatedAt: string) {
    await this.db.query(this.sql.removeEmpty, [requestId, updatedAt]);
  }
  async listPendingIntakes() {
    return (await this.db.query(this.sql.pending)).rows.map(mapIntake);
  }
  async listPendingWakeupIntakes() {
    return (await this.db.query(this.sql.wakeups)).rows.map(mapIntake);
  }
  async startIntake(requestId: string, cwd: string, initialRoleVersion?: string) {
    await this.db.query(this.sql.start, [
      requestId,
      cwd,
      new Date().toISOString(),
      initialRoleVersion ?? null,
    ]);
    const record = (await this.getIntake(requestId))!;
    if (record.cwd !== cwd) stale();
    return record;
  }
  async markIntakeManualOverride(sessionId: string) {
    await this.db.query(manualOverrideSQL(this.tables.intakes), [sessionId]);
  }
  private async writeIntake(tx: PluginSqlExecutor, record: MatterIntakeRecord) {
    const { rows } = await tx.query(this.sql.save, intakeValues(record));
    if (!rows[0]) stale();
    return mapIntake(rows[0]);
  }
  async saveIntake(record: MatterIntakeRecord, placement?: IntakePlacement) {
    const saved = await this.db.transaction(async (tx) => {
      if (placement) {
        const existingId = record.createdMatterId ? placement.parentId : record.targetMatterId;
        if (existingId) {
          const { rows } = await tx.query(
            `SELECT id FROM ${this.tables.matters} WHERE id=$1 AND status='active' FOR UPDATE`,
            [existingId],
          );
          if (!rows[0]) stale();
        }
      }
      const i = await this.writeIntake(tx, record);
      if (placement) {
        const {
          createdMatterId,
          createdTitle,
          createdSummary,
          sessionId,
          targetMatterId,
          requestId,
          updatedAt,
        } = i;
        if (createdMatterId)
          await tx.query(this.sql.create, [
            createdMatterId,
            createdTitle,
            createdSummary ?? '',
            placement.parentId ?? null,
            updatedAt,
          ]);
        await tx.query(this.sql.unfocus, [sessionId]);
        if (placement.reuse) {
          if (!(await tx.query(this.sql.focus, [sessionId, targetMatterId])).rows.length) stale();
          return i;
        }
        const bound = await tx.query(this.sql.bind, [
          sessionId,
          targetMatterId,
          placement.summary,
          updatedAt,
        ]);
        if (!bound.rows[0]) stale();
        for (const r of placement.roots)
          await this.putRoot(tx, targetMatterId!, r.rootKey, r.displayPath, requestId);
        await tx.query(`UPDATE ${this.tables.matters} SET updated_at=$1 WHERE id=$2`, [
          updatedAt,
          targetMatterId,
        ]);
      }
      return i;
    });
    this.touch();
    return saved;
  }
  async canUndoIntake(record: MatterIntakeRecord) {
    return Boolean((await this.db.query(this.sql.canUndo, [record.requestId])).rows[0]);
  }
  async undoIntake(record: MatterIntakeRecord) {
    const saved = await this.db.transaction(async (tx) => {
      const { matters, sessions, intakes, projectRoots } = this.tables;
      const ids = [record.requestId];
      // Lock the FK parent first to exclude new grants, memory, children and members.
      await tx.query(
        `SELECT m.id FROM ${matters} m JOIN ${intakes} i ON m.id=i.target_matter_id WHERE i.request_id=$1 FOR UPDATE OF m`,
        ids,
      );
      await tx.query(`SELECT * FROM ${intakes} WHERE request_id=$1 FOR UPDATE`, ids);
      await tx.query(
        `SELECT * FROM ${sessions} WHERE session_id=(SELECT session_id FROM ${intakes} WHERE request_id=$1) FOR UPDATE`,
        ids,
      );
      await tx.query(
        `SELECT root_key FROM ${projectRoots} WHERE matter_id=(SELECT target_matter_id FROM ${intakes} WHERE request_id=$1) AND added_by_request_id=$1 FOR UPDATE`,
        ids,
      );
      const i = requireUndoable((await tx.query(this.sql.canUndo, ids)).rows[0]);
      await tx.query(`DELETE FROM ${sessions} WHERE session_id=$1 AND matter_id=$2`, [
        i.sessionId,
        i.targetMatterId,
      ]);
      await tx.query(
        `UPDATE ${sessions} SET focused=TRUE WHERE session_id=$1 AND matter_id=(SELECT matter_id FROM ${sessions} WHERE session_id=$1 ORDER BY focused DESC, joined_at DESC LIMIT 1)`,
        [i.sessionId],
      );
      await tx.query(this.sql.unlink, ids);
      await tx.query(this.sql.transfer, [i.requestId, i.targetMatterId]);
      await tx.query(this.sql.cleanup, [i.requestId, i.targetMatterId]);
      if (i.createdMatterId)
        await tx.query(`DELETE FROM ${matters} WHERE id=$1`, [i.createdMatterId]);
      return this.writeIntake(tx, undone(i));
    });
    this.touch();
    return saved;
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
      `SELECT * FROM ${this.tables.matters}${where} ORDER BY ${MATTER_FIXED_ORDER_SQL}`,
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
        callback_batch_window_ms, default_stall_timeout_ms, stall_escalation_alerts,
        context_packs_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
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
        v.defaultStallTimeoutMs,
        v.stallEscalationAlerts,
        v.contextPacksJson,
        now,
        now,
      ],
    );
    this.touch();
    return mapMatter(res.rows[0]);
  }

  async getSettings() {
    this.ensureOpen();
    const { rows } = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key = 'matters_settings'`,
    );
    return parseSettings(rows[0]?.value);
  }

  async getEventCursor(): Promise<MatterEventCursor | undefined> {
    this.ensureOpen();
    return getEventCursorPostgres(this.db, this.tables);
  }

  async saveEventCursor(cursor: MatterEventCursor): Promise<void> {
    this.ensureOpen();
    await saveEventCursorPostgres(this.db, this.tables, cursor);
  }

  async getPresetLibrary() {
    this.ensureOpen();
    const { rows } = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.tables.settings} WHERE key='dispatch_presets'`,
    );
    return parseLibrary(rows[0]?.value);
  }

  async updateSettings(patch: Partial<MatterSettings>, write?: PresetWrite) {
    this.ensureOpen();
    const settings = await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${this.tables.settings}(key,value) VALUES ('matters_settings',$1)
        ON CONFLICT(key) DO NOTHING`,
        [JSON.stringify(parseSettings())],
      );
      const { rows } = await tx.query<{ value: string }>(
        `SELECT value FROM ${this.tables.settings} WHERE key = 'matters_settings' FOR UPDATE`,
      );
      const current = parseSettings(rows[0].value);
      // All changes, including library-only edits, lock the settings row first.
      if (write) {
        const library = await tx.query<{ value: string }>(
          `SELECT value FROM ${this.tables.settings} WHERE key='dispatch_presets'`,
        );
        assertPresetVersion(current, library.rows[0]?.value, write);
        await tx.query(
          `INSERT INTO ${this.tables.settings}(key,value) VALUES ('dispatch_presets',$1)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          [JSON.stringify(write.library)],
        );
      }
      const merged = mergeSettings(current, patch);
      await tx.query(`UPDATE ${this.tables.settings} SET value=$1 WHERE key='matters_settings'`, [
        JSON.stringify(merged),
      ]);
      return merged;
    });
    this.touch();
    return settings;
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
      const reparented = v.parentId !== current.parentId;
      if (reparented) {
        await this.assertValidParent(id, v.parentId, tx);
      }
      await tx.query(manualOverrideSQL(this.tables.intakes, 'created_matter_id=$1'), [id]);
      if (current.status !== 'archived' && input.status === 'archived') {
        const open = await tx.query(
          `SELECT 1 FROM ${this.tables.delegations}
        WHERE matter_id=$1 AND status NOT IN ('completed','cancelled') LIMIT 1`,
          [id],
        );
        assertArchivable(open.rows.length > 0);
        for (const row of (await tx.query(this.sql.archivedFocus, [id])).rows)
          await tx.query(this.sql.refocus, [row.session_id, id]);
      }
      const now = new Date().toISOString();
      const res = await tx.query<MatterRow>(
        `UPDATE ${this.tables.matters}
            SET parent_id = $1,
                sort_order = CASE WHEN $15 THEN NULL ELSE sort_order END,
                title = $2, summary = $3, status = $4, scope_key = $5,
                default_max_auto_rounds = $6, auto_wake_supervisors = $7,
                default_permission_mode = $8, callback_batch_window_ms = $9,
                default_stall_timeout_ms = $10, stall_escalation_alerts = $11,
                context_packs_json = $12, updated_at = $13
          WHERE id = $14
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
          v.defaultStallTimeoutMs,
          v.stallEscalationAlerts,
          v.contextPacksJson,
          now,
          id,
          reparented,
        ],
      );
      return res.rows[0];
    });
    this.touch();
    return mapMatter(row);
  }

  async reorderMatters(matterIds: readonly string[]): Promise<Matter[]> {
    this.ensureOpen();
    const updated = await reorderMattersPostgres(this.db, this.tables, matterIds);
    this.touch();
    return updated;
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
        `UPDATE ${this.tables.matters} SET parent_id = $1, sort_order = NULL, updated_at = $2 WHERE parent_id = $3`,
        [current.parentId, new Date().toISOString(), id],
      );
      await tx.query(`DELETE FROM ${this.tables.matters} WHERE id = $1`, [id]);
    });
    this.touch();
    return true;
  }

  async deleteMatterIfUnused(
    id: string,
    guard: AtomicUndoDeleteGuard,
  ): Promise<AtomicUndoDeleteResult> {
    this.ensureOpen();
    if (
      !(this.memory instanceof PostgresMatterMemoryStore) &&
      (await this.memory.list(id)).length > 0
    ) {
      return { deleted: false, reason: 'has_memory' };
    }
    const result = await deleteMatterIfUnusedPostgres(this.db, this.tables, id, guard);
    if (result.deleted) this.touch();
    return result;
  }

  async sessionBindings(sessionId: string) {
    return (
      await this.db.query<BindingRow>(
        `SELECT * FROM ${this.tables.sessions} WHERE session_id=$1 ORDER BY focused DESC, joined_at DESC`,
        [sessionId],
      )
    ).rows.map(mapBinding);
  }
  async getBinding(
    sessionId: string,
    matterId?: string,
  ): Promise<MatterSessionBinding | undefined> {
    this.ensureOpen();
    const res = await this.db.query<BindingRow>(
      `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1 AND ${matterId ? 'matter_id=$2' : 'focused'}`,
      matterId ? [sessionId, matterId] : [sessionId],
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
    const targetMatterId = input.matterId?.trim() || undefined;
    const row = await this.db.transaction(async (tx) => {
      const curRes = targetMatterId
        ? await tx.query<BindingRow>(
            `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1 AND matter_id = $2 FOR UPDATE`,
            [sessionId, targetMatterId],
          )
        : await tx.query<BindingRow>(
            `SELECT * FROM ${this.tables.sessions} WHERE session_id = $1 FOR UPDATE`,
            [sessionId],
          );
      if (!targetMatterId) {
        requireSingle(curRes.rows.length);
      }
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
          WHERE session_id = $9 AND matter_id = $10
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
          binding.matterId,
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
      `UPDATE ${this.tables.sessions} SET last_digest = $1, updated_at = $2 WHERE session_id = $3 AND focused`,
      [digest.slice(0, matterLimits.sessionDigestChars), new Date().toISOString(), sessionId],
    );
    if (res.rowCount) this.touch();
  }

  async recordSessionReply(sessionId: string, replyAt: string, preview: string): Promise<boolean> {
    this.ensureOpen();
    const links = await this.sessionBindings(sessionId);
    if (links.length > 1) return false;
    const existing = links[0];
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
        WHERE session_id = $1 AND focused`,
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
        WHERE session_id = $4 AND matter_id=$5`,
      [signature, requestId, new Date().toISOString(), sessionId, signature.split(':')[0]],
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
      global: await this.listGlobalMemories(),
      ancestors: inherited,
      own: await this.memory.list(matterId),
    };
  }

  async createMemory(matterId: string, input: CreateMatterMemoryInput) {
    await this.requireMatter(matterId);
    if (!this.memory.create)
      throw new PierError('memory_create_unsupported', '当前记忆后端不支持自动分配键。', 501);
    const entry = await this.memory.create(matterId, input);
    await this.memoryChanged(matterId);
    return entry;
  }

  async progressCheckpoint(matterId: string): Promise<ProgressCheckpoint | undefined> {
    const { rows } = await this.db.query<{ progress_json: string | null }>(
      `SELECT progress_json FROM ${this.tables.memory} WHERE matter_id=$1 AND key=$2`,
      [matterId, progressMemoryKey],
    );
    return rows[0]?.progress_json ? JSON.parse(rows[0].progress_json) : undefined;
  }

  async commitProgress({ matterId, previousUpdatedAt, memory, checkpoint }: ProgressCommit) {
    if (!(this.memory instanceof PostgresMatterMemoryStore))
      throw new PierError('distill_storage_unsupported', '当前记忆后端不支持原子精馏。', 409);
    await this.db.transaction(async (tx) => {
      const matter = await tx.query(
        `SELECT id FROM ${this.tables.matters} WHERE id=$1 AND status='active' FOR UPDATE`,
        [matterId],
      );
      const lead = await tx.query(
        `SELECT session_id FROM ${this.tables.sessions} WHERE matter_id=$1 AND session_id=$2 AND role='coordinator' AND work_state='active' FOR UPDATE`,
        [matterId, checkpoint.fromSessionId],
      );
      const old = await tx.query(
        `SELECT updated_at FROM ${this.tables.memory} WHERE matter_id=$1 AND key=$2 FOR UPDATE`,
        [matterId, progressMemoryKey],
      );
      if (!matter.rows.length || !lead.rows.length || old.rows[0]?.updated_at !== previousUpdatedAt)
        throw new PierError('distill_stale', '主控或交接记忆已变化。', 409);
      const saved = await new PostgresMatterMemoryStore(tx, this.tables).upsert(matterId, {
        ...memory,
        key: progressMemoryKey,
        updatedBy: checkpoint.fromSessionId,
      });
      await tx.query(`UPDATE ${this.tables.memory} SET progress_json=$1 WHERE id=$2`, [
        JSON.stringify(checkpoint),
        saved.id,
      ]);
      await tx.query(`UPDATE ${this.tables.matters} SET updated_at=$1 WHERE id=$2`, [
        saved.updatedAt,
        matterId,
      ]);
    });
    this.touch();
  }

  async upsertMemory(matterId: string, input: UpsertMatterMemoryInput): Promise<MatterMemoryEntry> {
    this.ensureOpen();
    await this.requireMatter(matterId);
    const entry = await this.memory.upsert(matterId, input);
    await this.memoryChanged(matterId);
    return entry;
  }

  private async memoryChanged(matterId: string) {
    if (!(this.memory instanceof PostgresMatterMemoryStore)) {
      await this.db.query(manualOverrideSQL(this.tables.intakes, 'target_matter_id=$1'), [
        matterId,
      ]);
    }
    await this.db.query(`UPDATE ${this.tables.matters} SET updated_at = $1 WHERE id = $2`, [
      new Date().toISOString(),
      matterId,
    ]);
    this.touch();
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

  async listExternalCoordinators(
    filter?: ListExternalCoordinatorsFilter,
  ): Promise<ExternalCoordinatorEntry[]> {
    this.ensureOpen();
    return listExternalCoordinatorsPostgres(this.db, this.tables, filter);
  }

  async getExternalCoordinator(id: string): Promise<ExternalCoordinatorEntry | undefined> {
    this.ensureOpen();
    return getExternalCoordinatorPostgres(this.db, this.tables, id);
  }

  async createExternalCoordinator(
    input: CreateExternalCoordinatorInput,
  ): Promise<ExternalCoordinatorEntry> {
    this.ensureOpen();
    const entry = await createExternalCoordinatorPostgres(this.db, this.tables, input);
    this.touch();
    return entry;
  }

  async updateExternalCoordinator(
    id: string,
    input: UpdateExternalCoordinatorInput,
  ): Promise<ExternalCoordinatorEntry> {
    this.ensureOpen();
    const entry = await updateExternalCoordinatorPostgres(this.db, this.tables, id, input);
    this.touch();
    return entry;
  }

  async deleteExternalCoordinator(id: string): Promise<boolean> {
    this.ensureOpen();
    const deleted = await deleteExternalCoordinatorPostgres(this.db, this.tables, id);
    if (deleted) this.touch();
    return deleted;
  }

  async recordDirectoryCall(input: RecordDirectoryCallInput): Promise<DirectoryCallAudit> {
    this.ensureOpen();
    return recordDirectoryCallPostgres(this.db, this.tables, input);
  }

  async recordDirectoryCallAndSettleClaim(
    input: RecordDirectoryCallInput,
  ): Promise<DirectoryCallAudit> {
    this.ensureOpen();
    return recordDirectoryCallAndSettleClaimPostgres(this.db, this.tables, input);
  }

  async getDirectoryCallByRequestId(requestId: string): Promise<DirectoryCallAudit | undefined> {
    this.ensureOpen();
    return getDirectoryCallByRequestIdPostgres(this.db, this.tables, requestId);
  }

  async claimDirectoryCall(input: Parameters<typeof claimDirectoryCallPostgres>[2]) {
    this.ensureOpen();
    return claimDirectoryCallPostgres(this.db, this.tables, input);
  }

  async getDirectoryCallClaim(requestId: string) {
    this.ensureOpen();
    return getDirectoryCallClaimPostgres(this.db, this.tables, requestId);
  }

  async takeoverDirectoryCallClaim(
    input: Parameters<typeof takeoverDirectoryCallClaimPostgres>[2],
  ) {
    this.ensureOpen();
    return takeoverDirectoryCallClaimPostgres(this.db, this.tables, input);
  }

  async updateDirectoryCallClaimProgress(
    input: Parameters<typeof updateDirectoryCallClaimProgressPostgres>[2],
  ): Promise<void> {
    this.ensureOpen();
    await updateDirectoryCallClaimProgressPostgres(this.db, this.tables, input);
  }

  async releaseDirectoryCallClaim(requestId: string, ownerInstanceId?: string): Promise<void> {
    this.ensureOpen();
    await releaseDirectoryCallClaimPostgres(this.db, this.tables, requestId, ownerInstanceId);
  }

  async listDirectoryCalls(filter?: ListDirectoryCallsFilter): Promise<DirectoryCallAudit[]> {
    this.ensureOpen();
    return listDirectoryCallsPostgres(this.db, this.tables, filter);
  }

  async countRecentPairSentCalls(
    sessionA: string,
    sessionB: string,
    sinceIso: string,
  ): Promise<number> {
    this.ensureOpen();
    return countRecentPairSentCallsPostgres(this.db, this.tables, sessionA, sessionB, sinceIso);
  }

  async getGlobalMemoryRevision(): Promise<number> {
    this.ensureOpen();
    return getGlobalMemoryRevisionPostgres(this.db, this.tables);
  }

  async listGlobalMemories(filter?: ListGlobalMemoriesFilter): Promise<GlobalMemoryEntry[]> {
    this.ensureOpen();
    return listGlobalMemoriesPostgres(this.db, this.tables, filter);
  }

  async getGlobalMemory(
    key: string,
    options?: { includeDeleted?: boolean },
  ): Promise<GlobalMemoryEntry | undefined> {
    this.ensureOpen();
    return getGlobalMemoryPostgres(this.db, this.tables, key, options);
  }

  async upsertGlobalMemory(input: UpsertGlobalMemoryInput): Promise<GlobalMemoryEntry> {
    this.ensureOpen();
    const entry = await upsertGlobalMemoryPostgres(this.db, this.tables, input);
    this.touch();
    return entry;
  }

  async deleteGlobalMemory(
    key: string,
    updatedBy?: string,
  ): Promise<{ deleted: boolean; entry?: GlobalMemoryEntry }> {
    this.ensureOpen();
    const result = await deleteGlobalMemoryPostgres(this.db, this.tables, key, updatedBy);
    if (result.deleted) this.touch();
    return result;
  }

  async listGlobalMemoryChangesSince(
    sinceRevision: number,
    maxRevision?: number,
  ): Promise<GlobalMemoryEntry[]> {
    this.ensureOpen();
    return listGlobalMemoryChangesSincePostgres(this.db, this.tables, sinceRevision, maxRevision);
  }

  async getSessionGlobalMemorySync(sessionId: string): Promise<GlobalMemorySyncState | undefined> {
    this.ensureOpen();
    return getSessionGlobalMemorySyncPostgres(this.db, this.tables, sessionId);
  }

  async listSessionGlobalMemorySync(): Promise<GlobalMemorySyncState[]> {
    this.ensureOpen();
    return listSessionGlobalMemorySyncPostgres(this.db, this.tables);
  }

  async markSessionGlobalMemorySeen(
    sessionId: string,
    seenRevision: number,
    requestId?: string,
    previousRevision?: number,
  ): Promise<GlobalMemorySyncState> {
    this.ensureOpen();
    const state = await markSessionGlobalMemorySeenPostgres(
      this.db,
      this.tables,
      sessionId,
      seenRevision,
      requestId,
      previousRevision,
    );
    this.touch();
    return state;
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
      globalMemoryCount: await countActiveGlobalMemoriesPostgres(this.db, this.tables),
      globalMemoryRevision: await this.getGlobalMemoryRevision(),
    };
  }

  async compactWorkspaceSnapshot(): Promise<MatterWorkspaceSnapshot> {
    this.ensureOpen();
    const snapshot = await this.db.transaction(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const mattersRes = await tx.query<MatterRow>(
        `SELECT * FROM ${this.tables.matters} ORDER BY ${MATTER_FIXED_ORDER_SQL}`,
      );
      const bindingsRes = await tx.query<BindingRow>(
        `SELECT * FROM ${this.tables.sessions} ORDER BY updated_at DESC`,
      );
      const delegations = await loadCompactDelegationsPostgres(tx, this.tables);
      const memoryCounts: Record<string, number> = {};
      if (!this.hasCustomMemoryStore) {
        const memCountsRes = await tx.query<{ matter_id: string; cnt: string | number }>(
          `SELECT matter_id, COUNT(*) AS cnt FROM ${this.tables.memory} GROUP BY matter_id`,
        );
        for (const row of memCountsRes.rows) memoryCounts[row.matter_id] = Number(row.cnt);
      }
      const globalMemoryCount = await countActiveGlobalMemoriesPostgres(tx, this.tables);
      const globalMemoryRevision = await getGlobalMemoryRevisionPostgres(tx, this.tables);
      const bindings = bindingsRes.rows.map((row) => {
        const b = mapBinding(row);
        return b.lastDigest ? { ...b, lastDigest: '' } : b;
      });
      return {
        enabled: true as const,
        revision: this.rev,
        matters: mattersRes.rows.map(mapMatter),
        bindings,
        delegations,
        memoryCounts,
        globalMemoryCount,
        globalMemoryRevision,
      };
    });
    if (this.hasCustomMemoryStore) {
      snapshot.memoryCounts = await this.memory.countByMatter();
    }
    return snapshot;
  }

  async readTopologySnapshot(): Promise<MatterTopologySnapshot> {
    this.ensureOpen();
    return readTopologySnapshotPostgres(this.db, this.tables);
  }

  async loadSettlementInputsForSessions(sessionIds: readonly string[]) {
    this.ensureOpen();
    return loadSettlementInputsPostgres(this.db, this.tables, sessionIds);
  }

  async handoverCoordinator(
    matterId: string,
    input: StoreHandoverCoordinatorInput,
  ): Promise<StoreHandoverCoordinatorResult> {
    this.ensureOpen();
    const result = await handoverCoordinatorPostgres(
      this.db,
      this.tables,
      matterId,
      input,
      (reqId) => Boolean(callbackAttempt(this, reqId)),
    );
    if (!result.alreadySoleCoordinator) this.touch();
    for (const supervisor of result.releasedSupervisors) {
      this.callbackReleases.committed(supervisor);
    }
    return result;
  }

  async getBootstrapOperation(requestId: string) {
    this.ensureOpen();
    return getBootstrapOperationPostgres(this.db, requestId);
  }

  async upsertBootstrapOperation(input: {
    requestId: string;
    matterId: string;
    coordinatorSessionId?: string;
    worktree?: import('./worktree.ts').WorktreeInfo;
  }) {
    this.ensureOpen();
    return upsertBootstrapOperationPostgres(this.db, input);
  }

  async recordPendingSessionGroupSync(input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  }) {
    this.ensureOpen();
    return recordPendingSessionGroupSyncPostgres(this.db, input);
  }

  async listPendingSessionGroupSyncs() {
    this.ensureOpen();
    return listPendingSessionGroupSyncsPostgres(this.db);
  }

  async markSessionGroupSyncCompleted(operationId: string) {
    this.ensureOpen();
    await markSessionGroupSyncCompletedPostgres(this.db, operationId);
  }
}
