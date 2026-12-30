import type { PluginPostgresDatabaseContext, PluginSubject } from '@ai-pier/core/plugin';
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
import { captainPgTables, migrateCaptainPostgres, type CaptainPgTables } from './migrations.ts';
import { PostgresCaptainInboxRepo } from './postgres-inbox.ts';
import { PostgresCaptainMetaRepo } from './postgres-meta.ts';
import { PostgresCaptainRoutingRepo } from './postgres-routing.ts';

export class PostgresCaptainStore implements CaptainStore {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly routing: PostgresCaptainRoutingRepo;
  private readonly inbox: PostgresCaptainInboxRepo;
  private readonly meta: PostgresCaptainMetaRepo;
  private initialized = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.tables = captainPgTables(db.schema);
    this.routing = new PostgresCaptainRoutingRepo(db, this.tables, () => this.bumpRevision());
    this.inbox = new PostgresCaptainInboxRepo(db, this.tables, () => this.bumpRevision());
    this.meta = new PostgresCaptainMetaRepo(db, this.tables);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await migrateCaptainPostgres(this.db, this.tables);
    this.initialized = true;
  }

  close(): void {
    // Hub owns the shared PostgreSQL pool lifecycle.
  }

  async getRevision(): Promise<number> {
    const res = await this.db.query<{ value: string }>(
      `SELECT value FROM ${this.tables.meta} WHERE key = 'revision'`,
    );
    return res.rows[0] ? Number(res.rows[0].value) : 1;
  }

  private async bumpRevision(): Promise<number> {
    const res = await this.db.query<{ value: string }>(
      `INSERT INTO ${this.tables.meta} (key, value) VALUES ('revision', '2')
       ON CONFLICT (key) DO UPDATE SET value = ((${this.tables.meta}.value)::BIGINT + 1)::TEXT
       RETURNING value`,
    );
    return Number(res.rows[0]?.value ?? 1);
  }

  async listCaptains(filter?: {
    workspaceId?: string;
    ownerId?: string;
  }): Promise<CaptainInstance[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.workspaceId) {
      params.push(filter.workspaceId);
      clauses.push(`workspace_id = $${params.length}`);
    }
    if (filter?.ownerId) {
      params.push(filter.ownerId);
      clauses.push(`owner_id = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<RawCaptainRow>(
      `SELECT * FROM ${this.tables.captains} ${where} ORDER BY created_at ASC, id ASC`,
      params,
    );
    return res.rows.map(mapCaptainRow);
  }

  async getCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
  ): Promise<CaptainInstance | undefined> {
    const res = await this.db.query<RawCaptainRow>(
      `SELECT * FROM ${this.tables.captains} WHERE workspace_id = $1 AND owner_id = $2 AND id = $3`,
      [workspaceId, ownerId, id],
    );
    return res.rows[0] ? mapCaptainRow(res.rows[0]) : undefined;
  }

  async getCaptainById(id: string): Promise<CaptainInstance | undefined> {
    const res = await this.db.query<RawCaptainRow>(
      `SELECT * FROM ${this.tables.captains} WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? mapCaptainRow(res.rows[0]) : undefined;
  }

  async getCaptainBySessionId(sessionId: string): Promise<CaptainInstance | undefined> {
    const res = await this.db.query<RawCaptainRow>(
      `SELECT * FROM ${this.tables.captains} WHERE session_id = $1`,
      [sessionId],
    );
    return res.rows[0] ? mapCaptainRow(res.rows[0]) : undefined;
  }

  async createCaptain(input: CreateCaptainInput): Promise<CaptainInstance> {
    const now = new Date().toISOString();
    const scope = normalizeCaptainScope(input.scope ?? DEFAULT_CAPTAIN_SCOPE);
    const res = await this.db.query<RawCaptainRow>(
      `INSERT INTO ${this.tables.captains} (
         workspace_id, owner_id, id, name, enabled, agent, provider, model, cwd,
         session_id, generation, scope_json, policy_revision, version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0, 1, $13, $14)
       RETURNING *`,
      [
        input.workspaceId,
        input.ownerId,
        input.id,
        input.name,
        input.enabled !== false,
        input.agent,
        input.provider ?? null,
        input.model ?? null,
        input.cwd,
        input.sessionId ?? null,
        input.generation ?? 1,
        JSON.stringify(scope),
        now,
        now,
      ],
    );
    await this.bumpRevision();
    return mapCaptainRow(res.rows[0]!);
  }

  async updateCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
    patch: UpdateCaptainInput,
  ): Promise<CaptainInstance | undefined> {
    const current = await this.getCaptain(workspaceId, ownerId, id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    const nextScope = patch.scope ? normalizeCaptainScope(patch.scope) : current.scope;
    const nextSessionId =
      patch.sessionId === undefined ? (current.sessionId ?? null) : patch.sessionId;
    const nextProvider = patch.provider === undefined ? (current.provider ?? null) : patch.provider;
    const nextModel = patch.model === undefined ? (current.model ?? null) : patch.model;
    const res = await this.db.query<RawCaptainRow>(
      `UPDATE ${this.tables.captains}
       SET name = $1, enabled = $2, agent = $3, provider = $4, model = $5, cwd = $6,
           session_id = $7, generation = $8, scope_json = $9, policy_revision = $10,
           version = version + 1, updated_at = $11
       WHERE workspace_id = $12 AND owner_id = $13 AND id = $14
       RETURNING *`,
      [
        patch.name ?? current.name,
        patch.enabled ?? current.enabled,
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
      ],
    );
    if (!res.rows[0]) return undefined;
    await this.bumpRevision();
    return mapCaptainRow(res.rows[0]);
  }

  async deleteCaptain(workspaceId: string, ownerId: string, id: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.tables.captains} WHERE workspace_id = $1 AND owner_id = $2 AND id = $3`,
      [workspaceId, ownerId, id],
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.bumpRevision();
      return true;
    }
    return false;
  }

  async getPreference(
    workspaceId: string,
    ownerId: string,
  ): Promise<CaptainPreference | undefined> {
    const res = await this.db.query<RawPreferenceRow>(
      `SELECT * FROM ${this.tables.preferences} WHERE workspace_id = $1 AND owner_id = $2`,
      [workspaceId, ownerId],
    );
    return res.rows[0] ? mapPreferenceRow(res.rows[0]) : undefined;
  }

  async setDefaultCaptain(
    workspaceId: string,
    ownerId: string,
    defaultCaptainId: string | null,
  ): Promise<CaptainPreference> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawPreferenceRow>(
      `INSERT INTO ${this.tables.preferences} (workspace_id, owner_id, default_captain_id, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, owner_id) DO UPDATE SET
         default_captain_id = EXCLUDED.default_captain_id,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [workspaceId, ownerId, defaultCaptainId, now],
    );
    await this.bumpRevision();
    return mapPreferenceRow(res.rows[0]!);
  }

  async createGeneration(input: CreateGenerationInput): Promise<CaptainGeneration> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawGenerationRow>(
      `INSERT INTO ${this.tables.generations} (
         captain_id, generation, create_request_id, session_id, state,
         seeded_at, retired_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8)
       RETURNING *`,
      [
        input.captainId,
        input.generation,
        input.createRequestId,
        input.sessionId ?? null,
        input.state,
        input.seededAt ?? null,
        now,
        now,
      ],
    );
    return mapGenerationRow(res.rows[0]!);
  }

  async getGenerationByRequestId(createRequestId: string): Promise<CaptainGeneration | undefined> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE create_request_id = $1`,
      [createRequestId],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async getGenerationBySessionId(sessionId: string): Promise<CaptainGeneration | undefined> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE session_id = $1`,
      [sessionId],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async listGenerations(captainId: string): Promise<CaptainGeneration[]> {
    const res = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE captain_id = $1 ORDER BY generation DESC`,
      [captainId],
    );
    return res.rows.map(mapGenerationRow);
  }

  async listAllCaptainSessionIds(): Promise<string[]> {
    const res = await this.db.query<{ session_id: string }>(
      `SELECT session_id FROM ${this.tables.generations} WHERE session_id IS NOT NULL
       UNION
       SELECT session_id FROM ${this.tables.captains} WHERE session_id IS NOT NULL`,
    );
    return res.rows.map((r) => r.session_id);
  }

  async updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      seededAt?: string;
      retiredAt?: string;
    },
  ): Promise<CaptainGeneration | undefined> {
    const existing = await this.db.query<RawGenerationRow>(
      `SELECT * FROM ${this.tables.generations} WHERE captain_id = $1 AND generation = $2`,
      [captainId, generation],
    );
    if (!existing.rows[0]) return undefined;
    const current = mapGenerationRow(existing.rows[0]);
    const now = new Date().toISOString();
    const res = await this.db.query<RawGenerationRow>(
      `UPDATE ${this.tables.generations}
       SET session_id = $1, state = $2, seeded_at = $3, retired_at = $4, updated_at = $5
       WHERE captain_id = $6 AND generation = $7
       RETURNING *`,
      [
        patch.sessionId ?? current.sessionId ?? null,
        patch.state ?? current.state,
        patch.seededAt ?? current.seededAt ?? null,
        patch.retiredAt ?? current.retiredAt ?? null,
        now,
        captainId,
        generation,
      ],
    );
    return res.rows[0] ? mapGenerationRow(res.rows[0]) : undefined;
  }

  async saveSubject(captainId: string, subject: PluginSubject): Promise<CaptainSubjectRecord> {
    const now = new Date().toISOString();
    const metadataJson = subject.metadata ? JSON.stringify(subject.metadata) : null;
    const res = await this.db.query<RawSubjectRow>(
      `INSERT INTO ${this.tables.subjects} (captain_id, subject_id, subject_role, subject_metadata, captured_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (captain_id) DO UPDATE SET
         subject_id = EXCLUDED.subject_id,
         subject_role = EXCLUDED.subject_role,
         subject_metadata = EXCLUDED.subject_metadata,
         captured_at = EXCLUDED.captured_at
       RETURNING *`,
      [captainId, subject.id, subject.role, metadataJson, now],
    );
    return mapSubjectRow(res.rows[0]!);
  }

  async getSubject(captainId: string): Promise<CaptainSubjectRecord | undefined> {
    const res = await this.db.query<RawSubjectRow>(
      `SELECT * FROM ${this.tables.subjects} WHERE captain_id = $1`,
      [captainId],
    );
    return res.rows[0] ? mapSubjectRow(res.rows[0]) : undefined;
  }

  async listPolicies(captainId: string): Promise<CaptainPolicyEntry[]> {
    const res = await this.db.query<RawPolicyRow>(
      `SELECT * FROM ${this.tables.policies} WHERE captain_id = $1 ORDER BY key ASC`,
      [captainId],
    );
    return res.rows.map(mapPolicyRow);
  }

  async upsertPolicy(captainId: string, key: string, value: string): Promise<CaptainPolicyEntry> {
    const now = new Date().toISOString();
    const res = await this.db.query<RawPolicyRow>(
      `INSERT INTO ${this.tables.policies} (captain_id, key, value, revision, updated_at)
       VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (captain_id, key) DO UPDATE SET
         value = EXCLUDED.value,
         revision = ${this.tables.policies}.revision + 1,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [captainId, key, value, now],
    );
    await this.bumpRevision();
    return mapPolicyRow(res.rows[0]!);
  }

  async deletePolicy(captainId: string, key: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM ${this.tables.policies} WHERE captain_id = $1 AND key = $2`,
      [captainId, key],
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.bumpRevision();
      return true;
    }
    return false;
  }

  createTurn(input: CreateTurnInput): Promise<CaptainTurnRecord> {
    return this.meta.createTurn(input);
  }

  getTurnByRequestId(inputRequestId: string): Promise<CaptainTurnRecord | undefined> {
    return this.meta.getTurnByRequestId(inputRequestId);
  }

  getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): Promise<CaptainTurnRecord | undefined> {
    return this.meta.getTurnBySourceTurnId(captainId, generation, sourceTurnId);
  }

  getLatestTurn(captainId: string, generation: number): Promise<CaptainTurnRecord | undefined> {
    return this.meta.getLatestTurn(captainId, generation);
  }

  updateTurnState(id: string, state: CaptainTurnState): Promise<CaptainTurnRecord | undefined> {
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
  listChoices(filter?: {
    captainId?: string;
    state?: CaptainChoiceState;
  }): Promise<CaptainChoiceRecord[]> {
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
  }): Promise<CaptainInboxItem[]> {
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
  enqueueTriage(
    captainId: string,
    itemId: string,
    availableAt: string,
  ): Promise<CaptainTriageQueueItem> {
    return this.inbox.enqueueTriage(captainId, itemId, availableAt);
  }
  claimNextTriageBatch(captainId: string, nowIso: string, batchId: string, maxItems: number) {
    return this.inbox.claimNextTriageBatch(captainId, nowIso, batchId, maxItems);
  }
  completeTriageBatch(
    batchId: string,
    state: Extract<CaptainTriageState, 'completed' | 'failed'>,
  ): Promise<void> {
    return this.inbox.completeTriageBatch(batchId, state);
  }
  listQueuedTriage(captainId?: string) {
    return this.inbox.listQueuedTriage(captainId);
  }

  // Cursors & outbox
  getCursor(workspaceId: string, consumer: string): Promise<CaptainCursorRecord | undefined> {
    return this.meta.getCursor(workspaceId, consumer);
  }

  saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): Promise<CaptainCursorRecord> {
    return this.meta.saveCursor(workspaceId, consumer, epoch, cursor);
  }

  recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): Promise<CaptainOutboxRecord> {
    return this.meta.recordOutbox(input);
  }

  markOutboxPublished(eventKey: string): Promise<void> {
    return this.meta.markOutboxPublished(eventKey);
  }
}
