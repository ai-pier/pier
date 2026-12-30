import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PluginSubject } from '@ai-pier/core/plugin';
import {
  DEFAULT_CAPTAIN_SCOPE,
  type CaptainChoiceRecord,
  type CaptainChoiceState,
  type CaptainCursorRecord,
  type CaptainEventType,
  type CaptainGeneration,
  type CaptainGenerationState,
  type CaptainInboxItem,
  type CaptainInboxState,
  type CaptainInstance,
  type CaptainOutboxRecord,
  type CaptainPolicyEntry,
  type CaptainPreference,
  type CaptainRouteAction,
  type CaptainRouteRecord,
  type CaptainRouteState,
  type CaptainSubjectRecord,
  type CaptainTriageQueueItem,
  type CaptainTriageState,
  type CaptainTurnRecord,
  type CaptainTurnState,
} from '../model.ts';
import { normalizeCaptainScope } from '../scope.ts';
import type {
  CaptainStore,
  CreateCaptainInput,
  CreateChoiceInput,
  CreateGenerationInput,
  CreateInboxItemInput,
  CreateRouteInput,
  CreateTurnInput,
  UpdateCaptainInput,
  UpdateRouteInput,
} from './contract.ts';
import {
  mapCaptainRow,
  mapGenerationRow,
  mapPolicyRow,
  mapPreferenceRow,
  mapSubjectRow,
  type RawCaptainRow,
  type RawGenerationRow,
  type RawPolicyRow,
  type RawPreferenceRow,
  type RawSubjectRow,
} from './mappers.ts';
import { migrateCaptainSqlite } from './migrations.ts';
import { SqliteCaptainInboxRepo } from './sqlite-inbox.ts';
import { SqliteCaptainMetaRepo } from './sqlite-meta.ts';
import { SqliteCaptainRoutingRepo } from './sqlite-routing.ts';

export class SqliteCaptainStore implements CaptainStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly routing: SqliteCaptainRoutingRepo;
  private readonly inbox: SqliteCaptainInboxRepo;
  private readonly meta: SqliteCaptainMetaRepo;
  private closed = false;

  constructor(stateDir: string) {
    this.dbPath = join(stateDir, 'plugins', 'captain', 'captain.sqlite');
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    migrateCaptainSqlite(this.db);
    this.routing = new SqliteCaptainRoutingRepo(this.db, () => this.bumpRevision());
    this.inbox = new SqliteCaptainInboxRepo(this.db, () => this.bumpRevision());
    this.meta = new SqliteCaptainMetaRepo(this.db);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  getRevision(): number {
    const row = this.db.prepare("SELECT value FROM captain_meta WHERE key = 'revision'").get() as
      | { value: string }
      | undefined;
    return row ? Number(row.value) : 1;
  }

  private bumpRevision(): number {
    const next = this.getRevision() + 1;
    this.db
      .prepare("INSERT OR REPLACE INTO captain_meta (key, value) VALUES ('revision', ?)")
      .run(String(next));
    return next;
  }

  listCaptains(filter?: { workspaceId?: string; ownerId?: string }): CaptainInstance[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter?.ownerId) {
      clauses.push('owner_id = ?');
      params.push(filter.ownerId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM captains ${where} ORDER BY created_at ASC, id ASC`)
      .all(...params) as unknown as RawCaptainRow[];
    return rows.map(mapCaptainRow);
  }

  getCaptain(workspaceId: string, ownerId: string, id: string): CaptainInstance | undefined {
    const row = this.db
      .prepare('SELECT * FROM captains WHERE workspace_id = ? AND owner_id = ? AND id = ?')
      .get(workspaceId, ownerId, id) as RawCaptainRow | undefined;
    return row ? mapCaptainRow(row) : undefined;
  }

  getCaptainById(id: string): CaptainInstance | undefined {
    const row = this.db.prepare('SELECT * FROM captains WHERE id = ?').get(id) as
      | RawCaptainRow
      | undefined;
    return row ? mapCaptainRow(row) : undefined;
  }

  getCaptainBySessionId(sessionId: string): CaptainInstance | undefined {
    const row = this.db.prepare('SELECT * FROM captains WHERE session_id = ?').get(sessionId) as
      | RawCaptainRow
      | undefined;
    return row ? mapCaptainRow(row) : undefined;
  }

  createCaptain(input: CreateCaptainInput): CaptainInstance {
    const now = new Date().toISOString();
    const scope = normalizeCaptainScope(input.scope ?? DEFAULT_CAPTAIN_SCOPE);
    this.db
      .prepare(
        `INSERT INTO captains (
           workspace_id, owner_id, id, name, enabled, agent, provider, model, cwd,
           session_id, generation, scope_json, policy_revision, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
      )
      .run(
        input.workspaceId,
        input.ownerId,
        input.id,
        input.name,
        input.enabled === false ? 0 : 1,
        input.agent,
        input.provider ?? null,
        input.model ?? null,
        input.cwd,
        input.sessionId ?? null,
        input.generation ?? 1,
        JSON.stringify(scope),
        now,
        now,
      );
    this.bumpRevision();
    return this.getCaptain(input.workspaceId, input.ownerId, input.id)!;
  }

  updateCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
    patch: UpdateCaptainInput,
  ): CaptainInstance | undefined {
    const current = this.getCaptain(workspaceId, ownerId, id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    const nextScope = patch.scope ? normalizeCaptainScope(patch.scope) : current.scope;
    const nextSessionId =
      patch.sessionId === undefined ? (current.sessionId ?? null) : patch.sessionId;
    const nextProvider = patch.provider === undefined ? (current.provider ?? null) : patch.provider;
    const nextModel = patch.model === undefined ? (current.model ?? null) : patch.model;
    this.db
      .prepare(
        `UPDATE captains
         SET name = ?, enabled = ?, agent = ?, provider = ?, model = ?, cwd = ?,
             session_id = ?, generation = ?, scope_json = ?, policy_revision = ?,
             version = version + 1, updated_at = ?
         WHERE workspace_id = ? AND owner_id = ? AND id = ?`,
      )
      .run(
        patch.name ?? current.name,
        (patch.enabled ?? current.enabled) ? 1 : 0,
        patch.agent ?? current.agent,
        nextProvider,
        nextModel,
        patch.cwd ?? current.cwd,
        nextSessionId,
        patch.generation ?? current.generation,
        JSON.stringify(nextScope),
        patch.policyRevision ?? current.policyRevision,
        now,
        workspaceId,
        ownerId,
        id,
      );
    this.bumpRevision();
    return this.getCaptain(workspaceId, ownerId, id);
  }

  deleteCaptain(workspaceId: string, ownerId: string, id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM captains WHERE workspace_id = ? AND owner_id = ? AND id = ?')
      .run(workspaceId, ownerId, id);
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return true;
    }
    return false;
  }

  getPreference(workspaceId: string, ownerId: string): CaptainPreference | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_preferences WHERE workspace_id = ? AND owner_id = ?')
      .get(workspaceId, ownerId) as RawPreferenceRow | undefined;
    return row ? mapPreferenceRow(row) : undefined;
  }

  setDefaultCaptain(
    workspaceId: string,
    ownerId: string,
    defaultCaptainId: string | null,
  ): CaptainPreference {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_preferences (workspace_id, owner_id, default_captain_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (workspace_id, owner_id) DO UPDATE SET
           default_captain_id = excluded.default_captain_id,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, ownerId, defaultCaptainId, now);
    this.bumpRevision();
    return this.getPreference(workspaceId, ownerId)!;
  }

  createGeneration(input: CreateGenerationInput): CaptainGeneration {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_generations (
           captain_id, generation, create_request_id, session_id, state,
           seeded_at, retired_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.captainId,
        input.generation,
        input.createRequestId,
        input.sessionId ?? null,
        input.state,
        input.seededAt ?? null,
        now,
        now,
      );
    return this.getGenerationByRequestId(input.createRequestId)!;
  }

  getGenerationByRequestId(createRequestId: string): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE create_request_id = ?')
      .get(createRequestId) as RawGenerationRow | undefined;
    return row ? mapGenerationRow(row) : undefined;
  }

  getGenerationBySessionId(sessionId: string): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE session_id = ?')
      .get(sessionId) as RawGenerationRow | undefined;
    return row ? mapGenerationRow(row) : undefined;
  }

  listGenerations(captainId: string): CaptainGeneration[] {
    const rows = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? ORDER BY generation DESC')
      .all(captainId) as unknown as RawGenerationRow[];
    return rows.map(mapGenerationRow);
  }

  listAllCaptainSessionIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT session_id FROM captain_generations WHERE session_id IS NOT NULL
         UNION
         SELECT session_id FROM captains WHERE session_id IS NOT NULL`,
      )
      .all() as Array<{ session_id: string }>;
    return rows.map((r) => r.session_id);
  }

  updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      seededAt?: string;
      retiredAt?: string;
    },
  ): CaptainGeneration | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(captainId, generation) as RawGenerationRow | undefined;
    if (!row) return undefined;
    const current = mapGenerationRow(row);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE captain_generations
         SET session_id = ?, state = ?, seeded_at = ?, retired_at = ?, updated_at = ?
         WHERE captain_id = ? AND generation = ?`,
      )
      .run(
        patch.sessionId ?? current.sessionId ?? null,
        patch.state ?? current.state,
        patch.seededAt ?? current.seededAt ?? null,
        patch.retiredAt ?? current.retiredAt ?? null,
        now,
        captainId,
        generation,
      );
    const updated = this.db
      .prepare('SELECT * FROM captain_generations WHERE captain_id = ? AND generation = ?')
      .get(captainId, generation) as unknown as RawGenerationRow;
    return mapGenerationRow(updated);
  }

  saveSubject(captainId: string, subject: PluginSubject): CaptainSubjectRecord {
    const now = new Date().toISOString();
    // Never persist bearer tokens or sensitive headers; store only id, role, and sanitized metadata.
    const metadataJson = subject.metadata ? JSON.stringify(subject.metadata) : null;
    this.db
      .prepare(
        `INSERT INTO captain_subjects (captain_id, subject_id, subject_role, subject_metadata, captured_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (captain_id) DO UPDATE SET
           subject_id = excluded.subject_id,
           subject_role = excluded.subject_role,
           subject_metadata = excluded.subject_metadata,
           captured_at = excluded.captured_at`,
      )
      .run(captainId, subject.id, subject.role, metadataJson, now);
    return this.getSubject(captainId)!;
  }

  getSubject(captainId: string): CaptainSubjectRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM captain_subjects WHERE captain_id = ?')
      .get(captainId) as RawSubjectRow | undefined;
    return row ? mapSubjectRow(row) : undefined;
  }

  listPolicies(captainId: string): CaptainPolicyEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM captain_policies WHERE captain_id = ? ORDER BY key ASC')
      .all(captainId) as unknown as RawPolicyRow[];
    return rows.map(mapPolicyRow);
  }

  upsertPolicy(captainId: string, key: string, value: string): CaptainPolicyEntry {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO captain_policies (captain_id, key, value, revision, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (captain_id, key) DO UPDATE SET
           value = excluded.value,
           revision = captain_policies.revision + 1,
           updated_at = excluded.updated_at`,
      )
      .run(captainId, key, value, now);
    this.bumpRevision();
    const row = this.db
      .prepare('SELECT * FROM captain_policies WHERE captain_id = ? AND key = ?')
      .get(captainId, key) as unknown as RawPolicyRow;
    return mapPolicyRow(row);
  }

  deletePolicy(captainId: string, key: string): boolean {
    const res = this.db
      .prepare('DELETE FROM captain_policies WHERE captain_id = ? AND key = ?')
      .run(captainId, key);
    if (Number(res.changes) > 0) {
      this.bumpRevision();
      return true;
    }
    return false;
  }

  createTurn(input: CreateTurnInput): CaptainTurnRecord {
    return this.meta.createTurn(input);
  }

  getTurnByRequestId(inputRequestId: string): CaptainTurnRecord | undefined {
    return this.meta.getTurnByRequestId(inputRequestId);
  }

  getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): CaptainTurnRecord | undefined {
    return this.meta.getTurnBySourceTurnId(captainId, generation, sourceTurnId);
  }

  getLatestTurn(captainId: string, generation: number): CaptainTurnRecord | undefined {
    return this.meta.getLatestTurn(captainId, generation);
  }

  updateTurnState(id: string, state: CaptainTurnState): CaptainTurnRecord | undefined {
    return this.meta.updateTurnState(id, state);
  }

  // Routing delegations
  createRoute(input: CreateRouteInput) {
    return this.routing.createRoute(input);
  }
  getRoute(id: string) {
    return this.routing.getRoute(id);
  }
  getRouteByKey(captainId: string, generation: number, sourceTurnId: string, itemKey: string) {
    return this.routing.getRouteByKey(captainId, generation, sourceTurnId, itemKey);
  }
  getRouteByRequestId(requestId: string) {
    return this.routing.getRouteByRequestId(requestId);
  }
  listRoutes(filter?: {
    captainId?: string;
    states?: readonly CaptainRouteState[];
    limit?: number;
  }) {
    return this.routing.listRoutes(filter);
  }
  claimRoute(
    id: string,
    expectedVersion: number,
    patch: {
      state: 'claimed' | 'dispatching';
      requestId?: string;
      action?: CaptainRouteAction;
      targetMatterId?: string;
      targetSessionId?: string;
    },
  ) {
    return this.routing.claimRoute(id, expectedVersion, patch);
  }
  updateRoute(id: string, patch: UpdateRouteInput) {
    return this.routing.updateRoute(id, patch);
  }
  createChoice(input: CreateChoiceInput) {
    return this.routing.createChoice(input);
  }
  getChoice(id: string) {
    return this.routing.getChoice(id);
  }
  getPendingChoiceByRouteId(routeId: string) {
    return this.routing.getPendingChoiceByRouteId(routeId);
  }
  listChoices(filter?: { captainId?: string; state?: CaptainChoiceState }): CaptainChoiceRecord[] {
    return this.routing.listChoices(filter);
  }
  claimChoice(id: string, captainId: string, optionId: string, expectedVersion: number) {
    return this.routing.claimChoice(id, captainId, optionId, expectedVersion);
  }
  settleChoice(id: string, expectedVersion: number, state: 'resolved' | 'cancelled' | 'expired') {
    return this.routing.settleChoice(id, expectedVersion, state);
  }

  // Inbox delegations
  createInboxItem(input: CreateInboxItemInput) {
    return this.inbox.createInboxItem(input);
  }
  getInboxItem(id: string) {
    return this.inbox.getInboxItem(id);
  }
  listInboxItems(filter?: {
    captainId?: string;
    ownerId?: string;
    state?: CaptainInboxState;
    limit?: number;
  }): CaptainInboxItem[] {
    return this.inbox.listInboxItems(filter);
  }
  claimInboxReply(id: string, captainId: string, expectedVersion: number, replyRequestId: string) {
    return this.inbox.claimInboxReply(id, captainId, expectedVersion, replyRequestId);
  }
  updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: { state: CaptainInboxState; snoozeUntil?: string | null; replyRequestId?: string },
  ) {
    return this.inbox.updateInboxState(id, captainId, expectedVersion, patch);
  }
  enqueueTriage(captainId: string, itemId: string, availableAt: string): CaptainTriageQueueItem {
    return this.inbox.enqueueTriage(captainId, itemId, availableAt);
  }
  claimNextTriageBatch(captainId: string, nowIso: string, batchId: string, maxItems: number) {
    return this.inbox.claimNextTriageBatch(captainId, nowIso, batchId, maxItems);
  }
  completeTriageBatch(
    batchId: string,
    state: Extract<CaptainTriageState, 'completed' | 'failed'>,
  ): void {
    this.inbox.completeTriageBatch(batchId, state);
  }
  listQueuedTriage(captainId?: string) {
    return this.inbox.listQueuedTriage(captainId);
  }

  // Cursors & outbox
  getCursor(workspaceId: string, consumer: string): CaptainCursorRecord | undefined {
    return this.meta.getCursor(workspaceId, consumer);
  }

  saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): CaptainCursorRecord {
    return this.meta.saveCursor(workspaceId, consumer, epoch, cursor);
  }

  recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): CaptainOutboxRecord {
    return this.meta.recordOutbox(input);
  }

  markOutboxPublished(eventKey: string): void {
    this.meta.markOutboxPublished(eventKey);
  }
}
