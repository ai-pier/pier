import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { PierError } from '@ai-pier/core';
import { requirePrivateStateDirectory } from '@ai-pier/core/local';
import type { z } from 'zod';
import type { createMatterSchema, memorySchema, updateMatterSchema } from './schemas.ts';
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
  ReviewRecord,
} from './model.ts';
import type { WorktreeInfo } from './worktree.ts';

export const mattersDatabase = 'matters-next.sqlite';
const open = "status NOT IN ('completed','cancelled')";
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
interface Memory extends z.infer<typeof memorySchema> {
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
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS matters (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL,
        parent_id TEXT REFERENCES matters(id), status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS matter_memory (
        matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE, key TEXT, title TEXT NOT NULL,
        content TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(matter_id,key));
      CREATE TABLE IF NOT EXISTS matter_sessions (
        session_id TEXT PRIMARY KEY, matter_id TEXT NOT NULL REFERENCES matters(id),
        role TEXT NOT NULL, context_mode TEXT NOT NULL, work_state TEXT NOT NULL DEFAULT 'active',
        summary TEXT, tags_json TEXT, indexed_at TEXT, indexed_by TEXT, indexed_session_updated_at TEXT,
        introduced_request_id TEXT);
      CREATE INDEX IF NOT EXISTS matter_roster ON matter_sessions(matter_id);
      CREATE TABLE IF NOT EXISTS matter_settings (
        id INTEGER PRIMARY KEY CHECK(id=1), auto_group_enabled INTEGER NOT NULL DEFAULT 1,
        auto_group_granularity TEXT NOT NULL DEFAULT 'project', dispatch_profiles_json TEXT NOT NULL DEFAULT '{}');
      INSERT OR IGNORE INTO matter_settings(id) VALUES (1);
      CREATE TABLE IF NOT EXISTS matter_delegations (
        id TEXT PRIMARY KEY, matter_id TEXT NOT NULL REFERENCES matters(id),
        supervisor_session_id TEXT NOT NULL, child_session_id TEXT NOT NULL, goal TEXT NOT NULL,
        acceptance_criteria TEXT, status TEXT NOT NULL DEFAULT 'active',
        auto_rounds INTEGER NOT NULL DEFAULT 0, max_auto_rounds INTEGER NOT NULL DEFAULT 3,
        input_rev INTEGER NOT NULL DEFAULT 1, result_rev INTEGER NOT NULL DEFAULT 0, result_turn_id TEXT,
        review_rev INTEGER NOT NULL DEFAULT 0, reviewed_result_rev INTEGER NOT NULL DEFAULT 0,
        callback_request_id TEXT, callback_kind TEXT, pending_callback INTEGER NOT NULL DEFAULT 0,
        last_child_activity TEXT, last_summary TEXT, escalation_json TEXT,
        dispatch_mode TEXT NOT NULL DEFAULT 'work', cwd TEXT NOT NULL, device_id TEXT,
        worktree_path TEXT, worktree_branch TEXT, worktree_repo_root TEXT, worktree_managed INTEGER NOT NULL DEFAULT 0,
        worktree_base_branch TEXT, worktree_base_commit TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_supervisor ON matter_delegations(child_session_id) WHERE ${open};
      CREATE INDEX IF NOT EXISTS supervisor ON matter_delegations(supervisor_session_id) WHERE ${open};
      CREATE TABLE IF NOT EXISTS matter_delegation_inputs (
        delegation_id TEXT REFERENCES matter_delegations(id), request_id TEXT, state TEXT NOT NULL,
        delivery TEXT NOT NULL, turn_id TEXT, queued_id TEXT, client_message_id TEXT, text_preview TEXT,
        PRIMARY KEY(delegation_id,request_id));
      CREATE TABLE IF NOT EXISTS matter_delegation_reviews (
        delegation_id TEXT REFERENCES matter_delegations(id), round INTEGER NOT NULL, review_rev INTEGER NOT NULL,
        decision TEXT NOT NULL, summary TEXT NOT NULL, findings_json TEXT NOT NULL,
        revision_message TEXT, options_json TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY(delegation_id,round), UNIQUE(delegation_id, review_rev));
    `);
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
    return this.db
      .prepare(sql)
      .all(...params)
      .map((row) => {
        const data: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) {
          if (value === null && key !== 'parent_id') continue;
          const name = key
            .replace(/_json$/, '')
            .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
          data[name] = key.endsWith('_json')
            ? JSON.parse(String(value))
            : ['pending_callback', 'auto_group_enabled', 'worktree_managed'].includes(key)
              ? Boolean(value)
              : value;
        }
        return data as T;
      });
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
  }
  assign(id: string, input: Assignment, introducedRequestId?: string) {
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
  requireDelegation(id: string) {
    const d = this.rows<Delegation>('SELECT * FROM matter_delegations WHERE id=?', id)[0];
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
      if ((child && child.matterId !== matterId) || this.forChild(childSessionId))
        throw new PierError('invalid_child', '子会话须属于同一事项且不能重复托管。', 409);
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
          input.maxAutoRounds ?? 3,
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
    d.updatedAt = now();
    this.db
      .prepare(
        `UPDATE matter_delegations SET status=?,auto_rounds=?,input_rev=?,result_rev=?,result_turn_id=?,
      review_rev=?,reviewed_result_rev=?,callback_request_id=?,callback_kind=?,pending_callback=?,last_child_activity=?,
      last_summary=?,escalation_json=?,worktree_managed=?,updated_at=? WHERE id=?`,
      )
      .run(
        d.status,
        d.autoRounds,
        d.inputRev,
        d.resultRev,
        d.resultTurnId ?? null,
        d.reviewRev,
        d.reviewedResultRev,
        d.callbackRequestId ?? null,
        d.callbackKind ?? null,
        +d.pendingCallback,
        d.lastChildActivity ?? null,
        d.lastSummary ?? null,
        d.escalation ? JSON.stringify(d.escalation) : null,
        +d.worktreeManaged,
        d.updatedAt,
        d.id,
      );
    return d;
  }
  inputs(id: string) {
    return this.rows<DelegationInput>(
      'SELECT * FROM matter_delegation_inputs WHERE delegation_id=?',
      id,
    );
  }
  putInput(id: string, i: DelegationInput) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO matter_delegation_inputs
      (delegation_id,request_id,state,delivery,turn_id,queued_id,client_message_id,text_preview) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        i.requestId,
        i.state,
        i.delivery,
        i.turnId ?? null,
        i.queuedId ?? null,
        i.clientMessageId ?? null,
        i.textPreview ?? null,
      );
  }
  clearInputs(id: string) {
    this.db.prepare('DELETE FROM matter_delegation_inputs WHERE delegation_id=?').run(id);
  }
  reviews(id: string) {
    return this.rows<ReviewRecord>(
      'SELECT * FROM matter_delegation_reviews WHERE delegation_id=? ORDER BY round',
      id,
    );
  }
  addReview(id: string, r: Review) {
    this.db
      .prepare(`INSERT INTO matter_delegation_reviews VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(
        id,
        this.reviews(id).length + 1,
        r.reviewRev,
        r.decision,
        r.summary,
        JSON.stringify(r.findings ?? []),
        r.revisionMessage ?? null,
        JSON.stringify(r.options ?? []),
        now(),
      );
  }
}
