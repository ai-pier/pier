import type { PluginPostgresDatabaseContext, PluginSubject } from '@ai-pier/core/plugin';
import {
  DEFAULT_CAPTAIN_SCOPE,
  type CaptainChannelOverride,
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
  type CaptainTriageVerdict,
  type CaptainTurnRecord,
  type CaptainTurnState,
} from '../model.ts';
import { normalizeCaptainScope } from '../scope.ts';
import type * as C from './contract.ts';
import { backfillPostgresLegacyUntriagedInbox } from './legacy-inbox-backfill.ts';
import {
  mapCaptainRow,
  mapPreferenceRow,
  type RawCaptainRow,
  type RawPreferenceRow,
} from './mappers.ts';
import { captainPgTables, migrateCaptainPostgres, type CaptainPgTables } from './migrations.ts';
import { PostgresCaptainInboxRepo } from './postgres-inbox.ts';
import { PostgresCaptainMetaRepo } from './postgres-meta.ts';
import { PostgresCaptainRoutingRepo } from './postgres-routing.ts';
import { PostgresCaptainRouteWatchRepo } from './route-watch.ts';
import { PostgresCaptainTriagePolicyRepo } from './triage-policy-store.ts';
import { PostgresCaptainWatchCursorRepo } from './watch-cursors.ts';

export class PostgresCaptainStore implements C.CaptainStore {
  private readonly db: PluginPostgresDatabaseContext;
  private readonly tables: CaptainPgTables;
  private readonly routing: PostgresCaptainRoutingRepo;
  private readonly routeWatch: PostgresCaptainRouteWatchRepo;
  private readonly watchCursors: PostgresCaptainWatchCursorRepo;
  private readonly inbox: PostgresCaptainInboxRepo;
  private readonly meta: PostgresCaptainMetaRepo;
  private readonly triage: PostgresCaptainTriagePolicyRepo;
  private initialized = false;

  constructor(db: PluginPostgresDatabaseContext) {
    this.db = db;
    this.tables = captainPgTables(db.schema);
    this.routing = new PostgresCaptainRoutingRepo(db, this.tables, () => this.bumpRevision());
    this.routeWatch = new PostgresCaptainRouteWatchRepo(db, this.tables, () => this.bumpRevision());
    this.watchCursors = new PostgresCaptainWatchCursorRepo(db, this.tables, () =>
      this.bumpRevision(),
    );
    this.inbox = new PostgresCaptainInboxRepo(db, this.tables, () => this.bumpRevision());
    this.meta = new PostgresCaptainMetaRepo(db, this.tables, () => this.bumpRevision());
    this.triage = new PostgresCaptainTriagePolicyRepo(db, this.tables, () => this.bumpRevision());
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await migrateCaptainPostgres(this.db, this.tables);
    await this.backfillLegacyUntriagedInbox();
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

  async createCaptain(input: C.CreateCaptainInput): Promise<CaptainInstance> {
    const now = new Date().toISOString();
    const scope = normalizeCaptainScope(input.scope ?? DEFAULT_CAPTAIN_SCOPE);
    const res = await this.db.query<RawCaptainRow>(
      `INSERT INTO ${this.tables.captains} (
         workspace_id, owner_id, id, name, enabled, agent, provider, model, effort, permission_mode, cwd,
         session_id, generation, scope_json, policy_revision, version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 0, 1, $15, $16)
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
        input.effort ?? null,
        input.permissionMode ?? null,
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
    patch: C.UpdateCaptainInput,
  ): Promise<CaptainInstance | undefined> {
    const current = await this.getCaptain(workspaceId, ownerId, id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    const nextScope = patch.scope ? normalizeCaptainScope(patch.scope) : current.scope;
    const nextSessionId =
      patch.sessionId === undefined ? (current.sessionId ?? null) : patch.sessionId;
    const nextProvider = patch.provider === undefined ? (current.provider ?? null) : patch.provider;
    const nextModel = patch.model === undefined ? (current.model ?? null) : patch.model;
    const nextEffort = patch.effort === undefined ? (current.effort ?? null) : patch.effort;
    const nextPermissionMode =
      patch.permissionMode === undefined ? (current.permissionMode ?? null) : patch.permissionMode;
    const res = await this.db.query<RawCaptainRow>(
      `UPDATE ${this.tables.captains}
       SET name = $1, enabled = $2, agent = $3, provider = $4, model = $5, effort = $6, permission_mode = $7, cwd = $8,
           session_id = $9, generation = $10, scope_json = $11, policy_revision = $12,
           version = version + 1, updated_at = $13
       WHERE workspace_id = $14 AND owner_id = $15 AND id = $16
       RETURNING *`,
      [
        patch.name ?? current.name,
        patch.enabled ?? current.enabled,
        patch.agent ?? current.agent,
        nextProvider,
        nextModel,
        nextEffort,
        nextPermissionMode,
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

  createGeneration(input: C.CreateGenerationInput): Promise<CaptainGeneration> {
    return this.meta.createGeneration(input);
  }
  allocateNextGeneration(
    input: C.AllocateNextGenerationInput,
  ): Promise<C.AllocateNextGenerationResult> {
    return this.meta.allocateNextGeneration(input);
  }
  commitHandoverGeneration(
    input: C.CommitHandoverGenerationInput,
  ): Promise<C.CommitHandoverGenerationResult> {
    return this.meta.commitHandoverGeneration(input);
  }
  getGenerationByRequestId(createRequestId: string): Promise<CaptainGeneration | undefined> {
    return this.meta.getGenerationByRequestId(createRequestId);
  }
  getGenerationBySessionId(sessionId: string): Promise<CaptainGeneration | undefined> {
    return this.meta.getGenerationBySessionId(sessionId);
  }
  listGenerations(captainId: string): Promise<CaptainGeneration[]> {
    return this.meta.listGenerations(captainId);
  }
  listAllCaptainSessionIds(): Promise<string[]> {
    return this.meta.listAllCaptainSessionIds();
  }
  updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      channelOverride?: CaptainChannelOverride | null;
      seededAt?: string;
      retiredAt?: string;
    },
  ): Promise<CaptainGeneration | undefined> {
    return this.meta.updateGeneration(captainId, generation, patch);
  }
  saveSubject(captainId: string, subject: PluginSubject): Promise<CaptainSubjectRecord> {
    return this.meta.saveSubject(captainId, subject);
  }
  getSubject(captainId: string): Promise<CaptainSubjectRecord | undefined> {
    return this.meta.getSubject(captainId);
  }
  listPolicies(captainId: string): Promise<CaptainPolicyEntry[]> {
    return this.meta.listPolicies(captainId);
  }
  upsertPolicy(captainId: string, key: string, value: string): Promise<CaptainPolicyEntry> {
    return this.meta.upsertPolicy(captainId, key, value);
  }
  deletePolicy(captainId: string, key: string): Promise<boolean> {
    return this.meta.deletePolicy(captainId, key);
  }

  createTurn(input: C.CreateTurnInput): Promise<CaptainTurnRecord> {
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
  createRoute(input: C.CreateRouteInput) {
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
    captainIds?: readonly string[];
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
  updateRoute(id: string, patch: C.UpdateRouteInput) {
    return this.routing.updateRoute(id, patch);
  }
  armRouteWatch(input: C.ArmRouteWatchInput) {
    return this.routeWatch.armRouteWatch(input);
  }
  listWatchingRoutes(filter?: C.ListWatchingRoutesFilter) {
    return this.routeWatch.listWatchingRoutes(filter);
  }
  claimWatchingRoutesCallback(input: C.ClaimWatchingRoutesCallbackInput) {
    return this.routeWatch.claimWatchingRoutesCallback(input);
  }
  settleWatchingRoutes(input: C.SettleWatchingRoutesInput) {
    return this.routeWatch.settleWatchingRoutes(input);
  }
  getWatchCursor(captainId: string, sessionId: string) {
    return this.watchCursors.getWatchCursor(captainId, sessionId);
  }
  listWatchCursors(filter?: C.ListWatchCursorsFilter) {
    return this.watchCursors.listWatchCursors(filter);
  }
  upsertWatchCursor(input: C.UpsertWatchCursorInput) {
    return this.watchCursors.upsertWatchCursor(input);
  }
  claimWatchCursorPending(input: C.ClaimWatchCursorPendingInput) {
    return this.watchCursors.claimWatchCursorPending(input);
  }
  settleWatchCursor(input: C.SettleWatchCursorInput) {
    return this.watchCursors.settleWatchCursor(input);
  }
  createChoice(input: C.CreateChoiceInput) {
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
    captainIds?: readonly string[];
    state?: CaptainChoiceState;
    limit?: number;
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
  createInboxItem(input: C.CreateInboxItemInput) {
    return this.inbox.createInboxItem(input);
  }
  upsertSelfInboxItem(input: C.UpsertSelfInboxItemInput) {
    return this.inbox.upsertSelfInboxItem(input);
  }
  getInboxItem(id: string) {
    return this.inbox.getInboxItem(id);
  }
  listInboxItems(filter?: C.ListInboxItemsFilter): Promise<CaptainInboxItem[]> {
    return this.inbox.listInboxItems(filter);
  }
  countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): Promise<C.OpenActionableInboxCountRow[]> {
    return this.inbox.countOpenActionableInboxBySession(filter);
  }
  listOpenInboxBySession(sessionId: string): Promise<CaptainInboxItem[]> {
    return this.inbox.listOpenInboxBySession(sessionId);
  }
  listOpenInboxByDelegation(delegationId: string): Promise<CaptainInboxItem[]> {
    return this.inbox.listOpenInboxByDelegation(delegationId);
  }
  findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): Promise<CaptainInboxItem | undefined> {
    return this.inbox.findInboxByReplyRequestId(captainId, replyRequestId, sessionId);
  }
  findRecentParentDecisionByPeerSource(
    input: C.FindRecentParentDecisionInput,
  ): Promise<CaptainInboxItem | undefined> {
    return this.inbox.findRecentParentDecisionByPeerSource(input);
  }
  supersedeOpenL1InboxBySessions(input: C.SupersedeOpenL1InboxInput): Promise<CaptainInboxItem[]> {
    return this.inbox.supersedeOpenL1InboxBySessions(input);
  }
  resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: C.ResolveInboxExternallyPatch,
  ): Promise<CaptainInboxItem | undefined> {
    return this.inbox.resolveInboxExternally(id, captainId, expectedVersion, patch);
  }
  backfillLegacyUntriagedInbox(
    options?: C.LegacyInboxBackfillOptions,
  ): Promise<C.LegacyInboxBackfillResult> {
    return backfillPostgresLegacyUntriagedInbox(
      this.db,
      this.tables,
      () => this.bumpRevision(),
      options,
    );
  }
  claimInboxReply(id: string, captainId: string, expectedVersion: number, replyRequestId: string) {
    return this.inbox.claimInboxReply(id, captainId, expectedVersion, replyRequestId);
  }
  releaseInboxReplyClaim(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ) {
    return this.inbox.releaseInboxReplyClaim(id, captainId, expectedVersion, replyRequestId);
  }
  updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: C.UpdateInboxStatePatch,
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

  // Triage policy memory & digest archive delegations
  createTriagePolicy(input: C.CreateTriagePolicyInput) {
    return this.triage.createTriagePolicy(input);
  }
  getTriagePolicy(id: string) {
    return this.triage.getTriagePolicy(id);
  }
  listTriagePolicies(filter: {
    ownerSubject: string;
    captainId?: string;
    matterId?: string;
    includeGlobal?: boolean;
  }) {
    return this.triage.listTriagePolicies(filter);
  }
  deleteTriagePolicy(ownerSubject: string, id: string) {
    return this.triage.deleteTriagePolicy(ownerSubject, id);
  }
  createDigestEntry(input: C.CreateDigestEntryInput) {
    return this.triage.createDigestEntry(input);
  }
  listDigestEntries(filter: C.ListDigestEntriesFilter) {
    return this.triage.listDigestEntries(filter);
  }
  countDigestEntries(filter: Omit<C.ListDigestEntriesFilter, 'limit'>) {
    return this.triage.countDigestEntries(filter);
  }
  markDigestEntriesSeen(ownerId: string, captainId?: string) {
    return this.triage.markDigestEntriesSeen(ownerId, captainId);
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
