import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PluginSubject } from '@ai-pier/core/plugin';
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
import { backfillSqliteLegacyUntriagedInbox } from './legacy-inbox-backfill.ts';
import {
  mapCaptainRow,
  mapPreferenceRow,
  type RawCaptainRow,
  type RawPreferenceRow,
} from './mappers.ts';
import { migrateCaptainSqlite } from './migrations.ts';
import { SqliteCaptainRouteWatchRepo } from './route-watch.ts';
import { SqliteCaptainInboxRepo } from './sqlite-inbox.ts';
import { SqliteCaptainMetaRepo } from './sqlite-meta.ts';
import { SqliteCaptainRoutingRepo } from './sqlite-routing.ts';
import { SqliteCaptainTriagePolicyRepo } from './triage-policy-store.ts';
import { SqliteCaptainWatchCursorRepo } from './watch-cursors.ts';

export class SqliteCaptainStore implements C.CaptainStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly routing: SqliteCaptainRoutingRepo;
  private readonly routeWatch: SqliteCaptainRouteWatchRepo;
  private readonly watchCursors: SqliteCaptainWatchCursorRepo;
  private readonly inbox: SqliteCaptainInboxRepo;
  private readonly meta: SqliteCaptainMetaRepo;
  private readonly triage: SqliteCaptainTriagePolicyRepo;
  private closed = false;

  constructor(stateDir: string) {
    this.dbPath = join(stateDir, 'plugins', 'captain', 'captain.sqlite');
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    migrateCaptainSqlite(this.db);
    this.routing = new SqliteCaptainRoutingRepo(this.db, () => this.bumpRevision());
    this.routeWatch = new SqliteCaptainRouteWatchRepo(this.db, () => this.bumpRevision());
    this.watchCursors = new SqliteCaptainWatchCursorRepo(this.db, () => this.bumpRevision());
    this.inbox = new SqliteCaptainInboxRepo(this.db, () => this.bumpRevision());
    this.meta = new SqliteCaptainMetaRepo(this.db, () => this.bumpRevision());
    this.triage = new SqliteCaptainTriagePolicyRepo(this.db, () => this.bumpRevision());
    this.backfillLegacyUntriagedInbox();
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

  createCaptain(input: C.CreateCaptainInput): CaptainInstance {
    const now = new Date().toISOString();
    const scope = normalizeCaptainScope(input.scope ?? DEFAULT_CAPTAIN_SCOPE);
    this.db
      .prepare(
        `INSERT INTO captains (
           workspace_id, owner_id, id, name, enabled, agent, provider, model, effort, permission_mode, cwd,
           session_id, generation, scope_json, policy_revision, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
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
        input.effort ?? null,
        input.permissionMode ?? null,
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
    patch: C.UpdateCaptainInput,
  ): CaptainInstance | undefined {
    const current = this.getCaptain(workspaceId, ownerId, id);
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
    this.db
      .prepare(
        `UPDATE captains
         SET name = ?, enabled = ?, agent = ?, provider = ?, model = ?, effort = ?, permission_mode = ?, cwd = ?,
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

  createGeneration(input: C.CreateGenerationInput): CaptainGeneration {
    return this.meta.createGeneration(input);
  }
  allocateNextGeneration(input: C.AllocateNextGenerationInput): C.AllocateNextGenerationResult {
    return this.meta.allocateNextGeneration(input);
  }
  commitHandoverGeneration(
    input: C.CommitHandoverGenerationInput,
  ): C.CommitHandoverGenerationResult {
    return this.meta.commitHandoverGeneration(input);
  }
  getGenerationByRequestId(createRequestId: string): CaptainGeneration | undefined {
    return this.meta.getGenerationByRequestId(createRequestId);
  }
  getGenerationBySessionId(sessionId: string): CaptainGeneration | undefined {
    return this.meta.getGenerationBySessionId(sessionId);
  }
  listGenerations(captainId: string): CaptainGeneration[] {
    return this.meta.listGenerations(captainId);
  }
  listAllCaptainSessionIds(): string[] {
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
  ): CaptainGeneration | undefined {
    return this.meta.updateGeneration(captainId, generation, patch);
  }
  saveSubject(captainId: string, subject: PluginSubject): CaptainSubjectRecord {
    return this.meta.saveSubject(captainId, subject);
  }
  getSubject(captainId: string): CaptainSubjectRecord | undefined {
    return this.meta.getSubject(captainId);
  }
  listPolicies(captainId: string): CaptainPolicyEntry[] {
    return this.meta.listPolicies(captainId);
  }
  upsertPolicy(captainId: string, key: string, value: string): CaptainPolicyEntry {
    return this.meta.upsertPolicy(captainId, key, value);
  }
  deletePolicy(captainId: string, key: string): boolean {
    return this.meta.deletePolicy(captainId, key);
  }

  createTurn(input: C.CreateTurnInput): CaptainTurnRecord {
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
  }): CaptainChoiceRecord[] {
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
  listInboxItems(filter?: C.ListInboxItemsFilter): CaptainInboxItem[] {
    return this.inbox.listInboxItems(filter);
  }
  countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): C.OpenActionableInboxCountRow[] {
    return this.inbox.countOpenActionableInboxBySession(filter);
  }
  listOpenInboxBySession(sessionId: string): CaptainInboxItem[] {
    return this.inbox.listOpenInboxBySession(sessionId);
  }
  listOpenInboxByDelegation(delegationId: string): CaptainInboxItem[] {
    return this.inbox.listOpenInboxByDelegation(delegationId);
  }
  findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): CaptainInboxItem | undefined {
    return this.inbox.findInboxByReplyRequestId(captainId, replyRequestId, sessionId);
  }
  findRecentParentDecisionByPeerSource(
    input: C.FindRecentParentDecisionInput,
  ): CaptainInboxItem | undefined {
    return this.inbox.findRecentParentDecisionByPeerSource(input);
  }
  supersedeOpenL1InboxBySessions(input: C.SupersedeOpenL1InboxInput): CaptainInboxItem[] {
    return this.inbox.supersedeOpenL1InboxBySessions(input);
  }
  resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: C.ResolveInboxExternallyPatch,
  ): CaptainInboxItem | undefined {
    return this.inbox.resolveInboxExternally(id, captainId, expectedVersion, patch);
  }
  backfillLegacyUntriagedInbox(
    options?: C.LegacyInboxBackfillOptions,
  ): C.LegacyInboxBackfillResult {
    return backfillSqliteLegacyUntriagedInbox(this.db, () => this.bumpRevision(), options);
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
