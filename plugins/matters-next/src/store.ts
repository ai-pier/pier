import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { requirePrivateStateDirectory } from '@ai-pier/core/local';
import type { z } from 'zod';
import {
  matterLimits,
  type createMatterSchema,
  type memorySchema,
  type updateMatterSchema,
} from './schemas.ts';
import type {
  Assignment,
  Binding,
  CreateDelegation,
  Delegation,
  DispatchMode,
  Matter,
  MatterSettings,
  Note,
  Review,
} from './model.ts';
import type { IntakeRecord, ProjectRoot } from './grouping.ts';
import type { WorktreeInfo } from './worktree.ts';
import { initializeMattersSchema, OPEN_DELEGATION_SQL, queryRows } from './store-schema.ts';
import {
  insertDelegationReview,
  listDelegationInputs,
  listDelegationReviews,
  putDelegationInput,
  saveDelegationRow,
} from './store-delegations.ts';

export const mattersDatabase = 'matters-next.sqlite';
const open = OPEN_DELEGATION_SQL;
const now = () => new Date().toISOString();

export interface DelegationInput {
  requestId: string;
  state: 'dispatching' | 'delivered' | 'failed' | 'unknown' | 'acknowledged' | 'consumed';
  delivery: 'start' | 'queue' | 'steer';
  turnId?: string;
  queuedId?: string;
  clientMessageId?: string;
  textPreview?: string;
}
export interface Memory extends z.infer<typeof memorySchema> {
  matterId: string;
  key: string;
  updatedAt: string;
}

export class MattersStore {
  private readonly db: DatabaseSync;
  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    requirePrivateStateDirectory(stateDir);
    const path = join(stateDir, mattersDatabase);
    this.db = new DatabaseSync(path);
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    initializeMattersSchema(this.db);
  }

  close() {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // SQL column names map directly to API fields. JSON columns carry structured values.
  private rows<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return queryRows<T>(this.db, sql, ...params);
  }

  settings(patch?: Partial<MatterSettings>): MatterSettings {
    if (patch) {
      const next = { ...this.settings(), ...patch };
      this.db
        .prepare(
          'UPDATE matter_settings SET auto_group_enabled=?, auto_group_granularity=?, dispatch_profiles_json=?',
        )
        .run(
          +next.autoGroupEnabled,
          next.autoGroupGranularity,
          JSON.stringify(next.dispatchProfiles),
        );
    }
    return this.rows<MatterSettings>(
      'SELECT auto_group_enabled,auto_group_granularity,dispatch_profiles_json FROM matter_settings',
    )[0];
  }

  roots(matterId: string) {
    this.requireMatter(matterId);
    return this.rows<ProjectRoot>(
      'SELECT matter_id,root_key,display_path,added_at FROM matter_project_roots WHERE matter_id=? ORDER BY added_at',
      matterId,
    );
  }
  addRoot(matterId: string, rootKey: string, path: string, addedByRequestId?: string) {
    this.requireMatter(matterId);
    if (addedByRequestId) {
      this.db
        .prepare(
          'INSERT OR IGNORE INTO matter_project_roots(matter_id,root_key,display_path,added_at,added_by_request_id) VALUES(?,?,?,?,?)',
        )
        .run(matterId, rootKey, path, now(), addedByRequestId);
      this.db
        .prepare(
          'INSERT OR IGNORE INTO matter_intake_roots(request_id,matter_id,root_key) VALUES(?,?,?)',
        )
        .run(addedByRequestId, matterId, rootKey);
    } else {
      this.db
        .prepare(
          `INSERT INTO matter_project_roots(matter_id,root_key,display_path,added_at,added_by_request_id) VALUES(?,?,?,?,NULL)
           ON CONFLICT(matter_id,root_key) DO UPDATE SET display_path=excluded.display_path, added_by_request_id=NULL`,
        )
        .run(matterId, rootKey, path, now());
    }
    return this.roots(matterId);
  }
  removeRoot(matterId: string, rootKey: string) {
    this.db
      .prepare('DELETE FROM matter_project_roots WHERE matter_id=? AND root_key=?')
      .run(matterId, rootKey);
    return this.roots(matterId);
  }
  rootKnown(key: string) {
    return !!this.db.prepare('SELECT 1 FROM matter_project_roots WHERE root_key=?').get(key);
  }
  mattersForRoot(key: string): Matter[] {
    return this.rows<Matter>(
      `SELECT DISTINCT m.* FROM matter_project_roots r
       JOIN matters m ON m.id=r.matter_id
       LEFT JOIN matter_intake_records i ON i.created_matter_id=m.id
       WHERE r.root_key=? AND m.status='active'
         AND (i.granularity IS NULL OR i.granularity='project')
       ORDER BY m.created_at DESC`,
      key,
    );
  }
  projectForRoot(key: string) {
    return this.mattersForRoot(key)[0];
  }

  intake(requestId: string): IntakeRecord | undefined {
    return this.rows<IntakeRecord>(
      'SELECT * FROM matter_intake_records WHERE request_id=?',
      requestId,
    )[0];
  }
  sessionIntake(sessionId: string): IntakeRecord | undefined {
    return this.rows<IntakeRecord>(
      'SELECT * FROM matter_intake_records WHERE session_id=?',
      sessionId,
    )[0];
  }
  intakes() {
    return this.rows<IntakeRecord>(
      `SELECT * FROM matter_intake_records WHERE session_id IS NOT NULL AND decision IS NOT NULL
       AND manual_override=0 AND locked_standalone=0 AND undone_at IS NULL
       AND (suggestion_dismissed_at IS NULL OR pending_wakeup_json IS NOT NULL)`,
    );
  }
  pendingIntakes() {
    return this.rows<IntakeRecord>(
      'SELECT * FROM matter_intake_records WHERE session_id IS NULL OR pending_json IS NOT NULL',
    );
  }
  pendingWakeupIntakes() {
    return this.rows<IntakeRecord>(
      'SELECT * FROM matter_intake_records WHERE session_id IS NOT NULL AND pending_wakeup_json IS NOT NULL',
    );
  }
  startIntake(requestId: string, cwd: string, granularity: MatterSettings['autoGroupGranularity']) {
    this.db
      .prepare(
        `INSERT INTO matter_intake_records(request_id,cwd,granularity,created_at,updated_at)
                     VALUES(?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING`,
      )
      .run(requestId, cwd, granularity, now(), now());
  }
  saveIntake(i: IntakeRecord) {
    this.db
      .prepare(
        `UPDATE matter_intake_records SET session_id=?,root_key=?,decision=?,pending_json=?,
        target_matter_id=?,target_supervisor_id=?,duplicate_session_id=?,created_matter_id=?,created_title=?,
        created_delegation_id=?,suggestion_json=?,suggestion_shown_at=?,suggestion_dismissed_at=?,
        undone_at=?,locked_standalone=?,input_rev=?,manual_override=?,pending_wakeup_json=?,updated_at=? WHERE request_id=?`,
      )
      .run(
        i.sessionId ?? null,
        i.rootKey ?? null,
        i.decision ?? null,
        i.pending ? JSON.stringify(i.pending) : null,
        i.targetMatterId ?? null,
        i.targetSupervisorId ?? null,
        i.duplicateSessionId ?? null,
        i.createdMatterId ?? null,
        i.createdTitle ?? null,
        i.createdDelegationId ?? null,
        i.suggestion ? JSON.stringify(i.suggestion) : null,
        i.suggestionShownAt ?? null,
        i.suggestionDismissedAt ?? null,
        i.undoneAt ?? null,
        +i.lockedStandalone,
        i.inputRev,
        +i.manualOverride,
        i.pendingWakeup ? JSON.stringify(i.pendingWakeup) : null,
        now(),
        i.requestId,
      );
    return this.intake(i.requestId)!;
  }

  // A native session can receive user actions before its public ID has been linked to the request.
  interruptIntake(sessionId: string, reason: 'human' | 'manual' | 'undo') {
    return this.db
      .prepare(
        `INSERT INTO matter_intake_interruptions(session_id,reason)
         SELECT ?,? WHERE EXISTS(SELECT 1 FROM matter_intake_records WHERE session_id IS NULL)
         ON CONFLICT(session_id) DO UPDATE SET reason=excluded.reason
         WHERE excluded.reason='undo' OR reason='human'`,
      )
      .run(sessionId, reason).changes;
  }
  linkIntake(i: IntakeRecord, sessionId: string) {
    const prior = this.db
      .prepare('DELETE FROM matter_intake_interruptions WHERE session_id=? RETURNING reason')
      .get(sessionId);
    i.sessionId = sessionId;
    if (prior?.reason === 'human') i.inputRev = 1;
    if (prior?.reason === 'manual' || this.getBinding(sessionId)) i.manualOverride = true;
    if (prior?.reason === 'undo') {
      i.lockedStandalone = true;
      i.undoneAt = now();
    }
    if (prior || i.manualOverride) delete i.pending;
    const saved = this.saveIntake(i);
    this.db.exec(`DELETE FROM matter_intake_interruptions WHERE NOT EXISTS
      (SELECT 1 FROM matter_intake_records WHERE session_id IS NULL)`);
    return saved;
  }
  private manualOverride(sessionId: string) {
    this.transaction(() => {
      const existing = this.sessionIntake(sessionId);
      if (!existing) {
        this.interruptIntake(sessionId, 'manual');
        return;
      }
      const wakeup = existing.pendingWakeup;
      this.db
        .prepare(
          'UPDATE matter_intake_records SET manual_override=1,pending_json=NULL,pending_wakeup_json=NULL,updated_at=? WHERE session_id=?',
        )
        .run(now(), sessionId);
      if (wakeup?.delegationId) {
        const prev = this.inputs(wakeup.delegationId).find(
          (entry) => entry.requestId === wakeup.requestId,
        );
        if (prev && prev.state === 'dispatching') {
          this.putInput(wakeup.delegationId, { ...prev, state: 'failed' });
        }
      }
    });
  }

  canUndoIntake(i: IntakeRecord): boolean {
    if (
      !i.sessionId ||
      !i.targetMatterId ||
      i.undoneAt ||
      i.lockedStandalone ||
      i.manualOverride ||
      !['create_matter', 'join_as_coordinator', 'delegate_to_coordinator'].includes(
        i.decision ?? '',
      )
    )
      return false;
    const binding = this.getBinding(i.sessionId);
    if (!binding || binding.matterId !== i.targetMatterId) return false;
    const supervised = this.db
      .prepare(
        `SELECT 1 FROM matter_delegations
         WHERE supervisor_session_id=? AND (? IS NULL OR id<>?)
         LIMIT 1`,
      )
      .get(i.sessionId, i.createdDelegationId ?? null, i.createdDelegationId ?? null);
    if (supervised) return false;
    const externalDelegation = this.db
      .prepare(
        `SELECT 1 FROM matter_delegations
         WHERE child_session_id=? AND ${open} AND (? IS NULL OR id<>?)
         LIMIT 1`,
      )
      .get(i.sessionId, i.createdDelegationId ?? null, i.createdDelegationId ?? null);
    if (externalDelegation) return false;
    const wroteMemory = this.db
      .prepare('SELECT 1 FROM matter_memory WHERE matter_id=? AND updated_by=? LIMIT 1')
      .get(i.targetMatterId, i.sessionId);
    if (wroteMemory) return false;
    if (i.createdDelegationId) {
      const d = this.getDelegation(i.createdDelegationId);
      if (
        !d ||
        d.childSessionId !== i.sessionId ||
        d.status === 'completed' ||
        d.status === 'cancelled'
      )
        return false;
    }
    if (i.createdMatterId) {
      if (!i.createdTitle) return false;
      const deletable = this.db
        .prepare(
          `SELECT 1 FROM matters
           WHERE id=? AND title=? AND summary='' AND status='active' AND parent_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM matter_sessions WHERE matter_id=matters.id AND session_id<>?)
             AND NOT EXISTS (SELECT 1 FROM matter_memory WHERE matter_id=matters.id)
             AND NOT EXISTS (
               SELECT 1 FROM matter_delegations
               WHERE matter_id=matters.id AND (? IS NULL OR id<>?)
             )
             AND NOT EXISTS (SELECT 1 FROM matters child WHERE child.parent_id=matters.id)
           LIMIT 1`,
        )
        .get(
          i.createdMatterId,
          i.createdTitle,
          i.sessionId,
          i.createdDelegationId ?? null,
          i.createdDelegationId ?? null,
        );
      if (!deletable) return false;
    }
    return true;
  }

  undoIntake(i: IntakeRecord) {
    if (i.sessionId) {
      const openSupervised = this.db
        .prepare(
          `SELECT 1 FROM matter_delegations WHERE supervisor_session_id=? AND ${open}` +
            (i.createdDelegationId ? ' AND id<>?' : ''),
        )
        .get(...(i.createdDelegationId ? [i.sessionId, i.createdDelegationId] : [i.sessionId]));
      if (openSupervised)
        throw new PierError(
          'delegation_open',
          '当前主控仍有进行中的子任务，请先处理后再撤销归组。',
          409,
        );
    }
    if (i.createdDelegationId) {
      this.clearInputs(i.createdDelegationId);
      this.db
        .prepare('DELETE FROM matter_delegation_reviews WHERE delegation_id=?')
        .run(i.createdDelegationId);
      this.db
        .prepare('DELETE FROM matter_delegations WHERE id=? AND child_session_id=?')
        .run(i.createdDelegationId, i.sessionId!);
    }
    if (
      i.targetMatterId &&
      !i.manualOverride &&
      !i.duplicateSessionId &&
      i.decision !== 'suggest_only' &&
      i.decision !== 'standalone'
    ) {
      this.db
        .prepare('DELETE FROM matter_sessions WHERE matter_id=? AND session_id=?')
        .run(i.targetMatterId, i.sessionId!);
      this.db
        .prepare(
          `DELETE FROM matter_project_roots
           WHERE matter_id=?
             AND added_by_request_id IS NOT NULL
             AND (
               added_by_request_id=?
               OR EXISTS (
                 SELECT 1 FROM matter_intake_roots own
                 WHERE own.request_id=?
                   AND own.matter_id=matter_project_roots.matter_id
                   AND own.root_key=matter_project_roots.root_key
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM matter_intake_records other
               WHERE other.target_matter_id=matter_project_roots.matter_id
                 AND other.request_id<>?
                 AND other.undone_at IS NULL
                 AND other.locked_standalone=0
                 AND (
                   other.manual_override=0
                   OR EXISTS (
                     SELECT 1 FROM matter_sessions ms
                     WHERE ms.matter_id=matter_project_roots.matter_id
                       AND ms.session_id=other.session_id
                   )
                 )
                 AND other.decision IN ('create_matter','join_as_coordinator','delegate_to_coordinator')
                 AND (
                   other.root_key=matter_project_roots.root_key
                   OR EXISTS (
                     SELECT 1 FROM matter_intake_roots ir
                     WHERE ir.request_id=other.request_id
                       AND ir.matter_id=matter_project_roots.matter_id
                       AND ir.root_key=matter_project_roots.root_key
                   )
                 )
             )`,
        )
        .run(i.targetMatterId, i.requestId, i.requestId, i.requestId);
      this.db.prepare('DELETE FROM matter_intake_roots WHERE request_id=?').run(i.requestId);
    }
    if (i.createdMatterId && i.createdTitle) {
      this.db
        .prepare(
          `DELETE FROM matters WHERE id=? AND title=? AND summary='' AND status='active'
        AND parent_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM matter_sessions WHERE matter_id=matters.id)
        AND NOT EXISTS (SELECT 1 FROM matter_memory WHERE matter_id=matters.id)
        AND NOT EXISTS (SELECT 1 FROM matter_delegations WHERE matter_id=matters.id)
        AND NOT EXISTS (SELECT 1 FROM matter_project_roots WHERE matter_id=matters.id)
        AND NOT EXISTS (SELECT 1 FROM matters child WHERE child.parent_id=matters.id)`,
        )
        .run(i.createdMatterId, i.createdTitle);
    }
    delete i.pending;
    delete i.pendingWakeup;
    i.undoneAt = now();
    i.lockedStandalone = true;
    return this.saveIntake(i);
  }

  listMatters() {
    return this.rows<Matter>('SELECT * FROM matters ORDER BY updated_at DESC');
  }
  requireMatter(id: string) {
    const matter = this.rows<Matter>('SELECT * FROM matters WHERE id=?', id)[0];
    if (!matter) throw new PierError('matter_not_found', '事项不存在。', 404);
    return matter;
  }
  ancestors(id: string) {
    const result: Matter[] = [];
    let parent = this.requireMatter(id).parentId;
    while (parent) {
      const item = this.requireMatter(parent);
      result.unshift(item);
      parent = item.parentId;
    }
    return result;
  }
  createMatter(input: z.infer<typeof createMatterSchema>) {
    if (input.parentId) this.requireMatter(input.parentId);
    const id = randomUUID();
    this.db
      .prepare(
        'INSERT INTO matters(id,title,summary,parent_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      )
      .run(id, input.title, input.summary ?? '', input.parentId ?? null, now(), now());
    return this.requireMatter(id);
  }
  updateMatter(id: string, patch: z.infer<typeof updateMatterSchema>) {
    const m = { ...this.requireMatter(id), ...patch };
    if (m.parentId && (id === m.parentId || this.ancestors(m.parentId).some((a) => a.id === id)))
      throw new PierError('matter_cycle', '不能将事项移动到自身或其下级。', 409);
    this.db
      .prepare('UPDATE matters SET title=?,summary=?,parent_id=?,status=?,updated_at=? WHERE id=?')
      .run(m.title, m.summary, m.parentId, m.status, now(), id);
    return this.requireMatter(id);
  }
  deleteMatter(id: string) {
    this.requireMatter(id);
    if (
      this.bindings(id).length ||
      this.listMatters().some((m) => m.parentId === id) ||
      this.listDelegations().some((d) => d.matterId === id)
    )
      throw new PierError('matter_in_use', '事项仍有下级、会话或托管记录。', 409);
    this.db.prepare('DELETE FROM matters WHERE id=?').run(id);
  }
  memory(matterId: string) {
    this.requireMatter(matterId);
    return this.rows<Memory>(
      'SELECT * FROM matter_memory WHERE matter_id=? ORDER BY key',
      matterId,
    );
  }
  upsertMemory(matterId: string, key: string, input: z.infer<typeof memorySchema>) {
    this.requireMatter(matterId);
    this.db
      .prepare('INSERT OR REPLACE INTO matter_memory VALUES(?,?,?,?,?,?)')
      .run(matterId, key, input.title, input.content, input.updatedBy ?? null, now());
    return this.memory(matterId).find((m) => m.key === key)!;
  }
  deleteMemory(matterId: string, key: string) {
    this.requireMatter(matterId);
    return Boolean(
      this.db.prepare('DELETE FROM matter_memory WHERE matter_id=? AND key=?').run(matterId, key)
        .changes,
    );
  }
  bindings(matterId?: string) {
    return matterId
      ? this.rows<Binding>('SELECT * FROM matter_sessions WHERE matter_id=?', matterId)
      : this.rows<Binding>('SELECT * FROM matter_sessions');
  }
  getBinding(id: string): Binding | undefined {
    return this.rows<Binding>('SELECT * FROM matter_sessions WHERE session_id=?', id)[0];
  }
  requireBinding(id: string) {
    const binding = this.getBinding(id);
    if (!binding) throw new PierError('session_unassigned', '会话未归属事项。', 404);
    return binding;
  }
  unassign(id: string) {
    if (this.forChild(id) || this.hasChildren(id))
      throw new PierError('delegation_open', '请先处理关联托管。', 409);
    this.db.prepare('DELETE FROM matter_sessions WHERE session_id=?').run(id);
    this.manualOverride(id);
  }
  assign(
    id: string,
    input: Assignment,
    introducedRequestId?: string,
    source: 'manual' | 'intake' = 'manual',
  ) {
    this.requireMatter(input.matterId);
    const role = input.role ?? 'member';
    const mode = input.contextMode ?? (role === 'coordinator' ? 'collaborate' : 'organize');
    const prior = this.getBinding(id);
    if (prior?.matterId === input.matterId && prior.role === role && prior.contextMode === mode)
      return prior;
    if (prior && prior.matterId !== input.matterId) this.unassign(id);
    if (this.hasChildren(id) && (role !== 'coordinator' || mode !== 'collaborate'))
      throw new PierError('delegation_open', '请先处理主控的下级托管。', 409);
    this.db
      .prepare(
        `INSERT INTO matter_sessions(session_id,matter_id,role,context_mode,introduced_request_id)
      VALUES(?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET role=excluded.role,
      context_mode=excluded.context_mode,introduced_request_id=excluded.introduced_request_id`,
      )
      .run(id, input.matterId, role, mode, introducedRequestId ?? null);
    if (source === 'manual') this.manualOverride(id);
    return this.requireBinding(id);
  }
  markIntroduced(b: Binding, requestId: string) {
    this.db
      .prepare(
        'UPDATE matter_sessions SET introduced_request_id=? WHERE session_id=? AND matter_id=? AND role=?',
      )
      .run(requestId, b.sessionId, b.matterId, b.role);
  }
  note(id: string, patch: Note, updatedAt: string) {
    const next = { ...this.requireBinding(id), ...patch };
    this.db
      .prepare(
        `UPDATE matter_sessions SET summary=?,tags_json=?,work_state=?,indexed_at=?,
      indexed_by=?,indexed_session_updated_at=? WHERE session_id=?`,
      )
      .run(
        next.summary ?? null,
        JSON.stringify(next.tags ?? []),
        next.workState,
        now(),
        next.indexedBy ?? null,
        updatedAt,
        id,
      );
    return this.requireBinding(id);
  }
  requireSupervisor(matterId: string, id: string) {
    const lead = this.getBinding(id);
    if (
      lead?.matterId !== matterId ||
      lead.role !== 'coordinator' ||
      lead.contextMode !== 'collaborate' ||
      lead.workState !== 'active' ||
      this.requireMatter(matterId).status !== 'active'
    )
      throw new PierError('invalid_supervisor', '请指定本事项中活跃的协作主控。', 409);
  }
  listDelegations(onlyOpen = false) {
    return this.rows<Delegation>(
      'SELECT * FROM matter_delegations' + (onlyOpen ? ' WHERE ' + open : ''),
    );
  }
  getDelegation(id: string): Delegation | undefined {
    return this.rows<Delegation>('SELECT * FROM matter_delegations WHERE id=?', id)[0];
  }
  requireDelegation(id: string) {
    const d = this.getDelegation(id);
    if (!d) throw new PierError('delegation_not_found', '托管不存在。', 404);
    return d;
  }
  forChild(id: string): Delegation | undefined {
    return this.rows<Delegation>(
      `SELECT * FROM matter_delegations WHERE child_session_id=? AND ${open}`,
      id,
    )[0];
  }
  hasChildren(id: string) {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM matter_delegations WHERE supervisor_session_id=? AND ${open}`)
        .get(id),
    );
  }
  createDelegation(
    input: CreateDelegation,
    target: { cwd: string; deviceId?: string; mode?: DispatchMode; worktree?: WorktreeInfo },
  ) {
    return this.transaction(() => {
      const { matterId, supervisorSessionId, childSessionId } = input;
      this.requireSupervisor(matterId, supervisorSessionId);
      const child = this.getBinding(childSessionId);
      if (
        (child &&
          (child.matterId !== matterId ||
            child.contextMode !== 'collaborate' ||
            child.workState !== 'active')) ||
        this.forChild(childSessionId)
      )
        throw new PierError(
          'invalid_child',
          '子会话须属于同一事项、已启用协作且处于活跃状态，且不能重复托管。',
          409,
        );
      let cursor: string | undefined = supervisorSessionId;
      while (cursor) {
        if (cursor === childSessionId)
          throw new PierError('delegation_cycle', '不能循环托管。', 409);
        cursor = this.forChild(cursor)?.supervisorSessionId;
      }
      if (!child) this.assign(childSessionId, { matterId, contextMode: 'collaborate' });
      const id = randomUUID();
      const w = target.worktree;
      this.db
        .prepare(
          `INSERT INTO matter_delegations(id,matter_id,supervisor_session_id,child_session_id,goal,
        acceptance_criteria,max_auto_rounds,dispatch_mode,cwd,device_id,worktree_managed,worktree_path,worktree_branch,
        worktree_repo_root,worktree_base_branch,worktree_base_commit,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          matterId,
          supervisorSessionId,
          childSessionId,
          input.goal,
          input.acceptanceCriteria ?? null,
          input.maxAutoRounds ?? matterLimits.defaultMaxAutoRounds,
          target.mode ?? 'work',
          target.cwd,
          target.deviceId ?? null,
          w?.managed ? 1 : 0,
          w?.path ?? null,
          w?.branch ?? null,
          w?.repoRoot ?? null,
          w?.baseBranch ?? null,
          w?.baseCommit ?? null,
          now(),
          now(),
        );
      return this.requireDelegation(id);
    });
  }
  save(d: Delegation) {
    return saveDelegationRow(this.db, d, now());
  }
  inputs(id: string) {
    return listDelegationInputs(this.db, id);
  }
  putInput(id: string, i: DelegationInput) {
    putDelegationInput(this.db, id, i);
  }
  clearInputs(id: string) {
    this.db.prepare('DELETE FROM matter_delegation_inputs WHERE delegation_id=?').run(id);
  }
  reviews(id: string) {
    return listDelegationReviews(this.db, id);
  }
  addReview(id: string, r: Review) {
    insertDelegationReview(this.db, id, r, now());
  }
}
