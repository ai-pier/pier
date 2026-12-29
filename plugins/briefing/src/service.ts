import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import * as M from './model.ts';
import { BriefingCollector, DEFAULT_OWNER_ID } from './collector.ts';
import { CoordinatorMutex } from './coordinator-mutex.ts';
import { BriefingDigestRunner } from './digest-runner.ts';
import { BriefingScheduler } from './scheduler.ts';
import * as coordOps from './service-coordinators.ts';
import * as itemOps from './service-items.ts';
import * as ruleOps from './service-rules.ts';
import * as statusOps from './service-status.ts';
import { BriefingStateSynchronizer, type ReconcileInboxStateResult } from './state-sync.ts';
import type { BriefingStoreLike, ListBriefingItemsQuery } from './store-schema.ts';
import { TriageQueueRunner } from './triage-queue.ts';

export interface BriefingServiceOptions {
  digestTimeoutMs?: number;
  onboardingBacklogMs?: number;
  now?: () => number;
}

export class BriefingService {
  readonly host: PierPluginServerHost;
  readonly store: BriefingStoreLike;
  readonly collector: BriefingCollector;
  readonly digestRunner: BriefingDigestRunner;
  readonly triageQueue: TriageQueueRunner;
  readonly scheduler: BriefingScheduler;
  readonly stateSync: BriefingStateSynchronizer;
  private readonly coordinatorMutex = new CoordinatorMutex();
  private readonly onboardingBacklogMs?: number;
  private readonly now: () => number;

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    options: BriefingServiceOptions = {},
  ) {
    this.host = host;
    this.store = store;
    this.onboardingBacklogMs = options.onboardingBacklogMs;
    this.now = options.now ?? (() => Date.now());
    this.digestRunner = new BriefingDigestRunner(host, store, {
      digestTimeoutMs: options.digestTimeoutMs,
      coordinatorMutex: this.coordinatorMutex,
    });
    this.stateSync = new BriefingStateSynchronizer(host, store, this.now, DEFAULT_OWNER_ID);
    this.triageQueue = new TriageQueueRunner(
      store,
      {
        reconcileBeforeDispatch: (ownerId) => this.stateSync.reconcileInboxState(ownerId),
        executeBatch: async (ctx) => {
          const res = await this.digestRunner.runTriageBatch({
            ownerId: ctx.ownerId,
            coordinator: ctx.coordinator,
            batchId: ctx.batchId,
            dispatchRequestId: ctx.dispatchRequestId,
            items: ctx.items,
            trigger: 'debounce',
            onBlockedItems: ctx.onBlockedItems,
          });
          return {
            ok: res.ok,
            ...(res.terminalBlocked && { terminalBlocked: true }),
            ...(res.blockedItemIds && { blockedItemIds: res.blockedItemIds }),
            ...(res.blockedError && { blockedError: res.blockedError }),
            ...(res.error && { error: res.error }),
            ...(res.errorCode && { errorCode: res.errorCode }),
          };
        },
        reconcileStaleDispatch: (info) =>
          ruleOps.reconcileStaleTriageDispatch(this.host, this.store, info),
        onQueueStateChanged: () => this.host.notifyWorkspaceChange(),
        onError: (ownerId, coordinatorId, error) =>
          this.logBackgroundError(
            'pier.briefing.triage_queue_error',
            ownerId,
            coordinatorId,
            error,
          ),
      },
      this.now,
    );
    this.collector = new BriefingCollector(
      host,
      store,
      {
        onInboxMessageQueued: (ownerId, coordinatorId) => {
          void this.triageQueue.notifyEnqueued(ownerId, coordinatorId);
        },
        onCoordinatorTurnCompleted: (ownerId, coordinatorId, sessionId, turnId) => {
          void this.digestRunner.notifyCoordinatorTurnCompleted(
            ownerId,
            coordinatorId,
            sessionId,
            turnId,
          );
        },
        onCoordinatorTurnFailed: (ownerId, coordinatorId, sessionId, errorMessage) =>
          this.digestRunner.notifyCoordinatorTurnFailed(
            ownerId,
            coordinatorId,
            sessionId,
            errorMessage,
          ),
        onQueueChanged: () => this.host.notifyWorkspaceChange(),
      },
      this.now,
    );
    this.scheduler = new BriefingScheduler(
      store,
      {
        onTriggerDigest: async (ownerId, coordinatorId) => {
          await this.triageQueue.flushNow(ownerId, coordinatorId);
          this.host.notifyWorkspaceChange();
        },
        onError: (ownerId, coordinatorId, error) =>
          this.logBackgroundError('pier.briefing.scheduler_error', ownerId, coordinatorId, error),
      },
      this.now,
    );
  }

  private logBackgroundError(
    event: string,
    ownerId: string,
    coordinatorId: string,
    error: unknown,
  ): void {
    this.host.log('warn', event, {
      ownerId,
      coordinatorId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private itemDeps(): itemOps.ItemServiceDeps {
    return {
      host: this.host,
      store: this.store,
      readTopologySafe: async () => (await statusOps.readTopologyOverviewSafe(this.host)).items,
      assertSessionAccess: (req, action, sessionId) =>
        this.assertSessionAccess(req, action, sessionId),
    };
  }

  private rulesDeps(): ruleOps.RulesServiceDeps {
    return {
      host: this.host,
      store: this.store,
      collector: this.collector,
      digestRunner: this.digestRunner,
      triageQueue: this.triageQueue,
      scheduler: this.scheduler,
      coordinatorMutex: this.coordinatorMutex,
      now: this.now,
      readTopologyOverviewSafe: () => statusOps.readTopologyOverviewSafe(this.host),
      assertSessionAccess: (req, action, sessionId) =>
        this.assertSessionAccess(req, action, sessionId),
    };
  }

  private async withOwner<T>(
    request: unknown,
    action: 'read' | 'write',
    fn: (ownerId: string) => Promise<T>,
  ): Promise<T> {
    const ownerId = this.resolveOwner(request);
    await this.assertOwnerAccess(request, ownerId, action);
    return fn(ownerId);
  }

  async start(): Promise<void> {
    this.collector.start();
    await this.stateSync.reconcileAllKnownOwners();
    await this.triageQueue.start();
    await this.scheduler.start();
    this.host.registerAttentionProvider(async (ctx) => {
      const ownerId = ctx.principal?.role === 'user' ? ctx.principal.id : DEFAULT_OWNER_ID;
      await this.stateSync.reconcileInboxState(ownerId);
      return itemOps.buildActionNeededAttentionItems(
        this.store,
        ownerId,
        new Date(this.now()).toISOString(),
        ctx.sessionIds,
      );
    });
  }

  reconcileInboxState(ownerId: string): Promise<ReconcileInboxStateResult> {
    return this.stateSync.reconcileInboxState(ownerId);
  }

  async close(): Promise<void> {
    this.scheduler.stop();
    this.triageQueue.stop();
    this.collector.stop();
    this.digestRunner.close();
    await this.store.close();
  }

  resolveOwner(request: unknown): string {
    const principal = this.host.getRequestPrincipal(request);
    if (!principal) throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
    return principal.role === 'user' ? principal.id : DEFAULT_OWNER_ID;
  }

  async assertOwnerAccess(
    request: unknown,
    ownerId: string,
    action: 'read' | 'write',
  ): Promise<void> {
    const allowed = await this.host.authorizeResource(request, action, {
      type: 'briefing',
      id: ownerId,
      ...(ownerId !== DEFAULT_OWNER_ID && { ownerId }),
    });
    if (!allowed) throw new PierError('forbidden', '无权访问该收件箱资源。', 403);
  }

  async assertSessionAccess(
    request: unknown,
    action: 'read' | 'reply',
    sessionId: string,
  ): Promise<void> {
    const allowed = await this.host.authorizeSession(request, action, sessionId);
    if (!allowed) throw new PierError('forbidden', `无权访问目标会话（${sessionId}）。`, 403);
  }

  getStatus(request: unknown, coordinatorId?: string): Promise<M.BriefingStatusSnapshot> {
    return this.withOwner(request, 'read', async (ownerId) => {
      await this.stateSync.reconcileInboxState(ownerId);
      const topo = await statusOps.readTopologyOverviewSafe(this.host);
      return statusOps.buildBriefingStatusSnapshot({
        host: this.host,
        store: this.store,
        triageQueue: this.triageQueue,
        request,
        ownerId,
        coordinatorId,
        topology: topo.items,
        hasTopologyProvider: topo.hasProvider,
        nowMs: this.now(),
        onboardingBacklogMs: this.onboardingBacklogMs,
      });
    });
  }

  listCoordinators(request: unknown): Promise<{ coordinators: M.BriefingCoordinator[] }> {
    return this.withOwner(request, 'read', async (ownerId) => ({
      coordinators: await this.store.listCoordinators(ownerId),
    }));
  }

  getCoordinator(request: unknown, id: string): Promise<{ coordinator: M.BriefingCoordinator }> {
    return this.withOwner(request, 'read', async (ownerId) => {
      const coordinator = await this.store.getCoordinator(ownerId, id);
      if (!coordinator) throw new PierError('not_found', `总控实例不存在（${id}）。`, 404);
      return { coordinator };
    });
  }

  createCoordinator(
    request: unknown,
    input: M.BriefingCoordinatorCreateInput,
  ): Promise<{ coordinator: M.BriefingCoordinator }> {
    return this.withOwner(request, 'write', async (ownerId) => ({
      coordinator: await coordOps.createCoordinatorRecord({
        store: this.store,
        scheduler: this.scheduler,
        triageQueue: this.triageQueue,
        host: this.host,
        ownerId,
        data: input,
        assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
      }),
    }));
  }

  updateCoordinator(
    request: unknown,
    id: string,
    patch: M.BriefingCoordinatorPatch,
  ): Promise<{ coordinator: M.BriefingCoordinator }> {
    return this.withOwner(request, 'write', async (ownerId) => ({
      coordinator: await ruleOps.updateScopedCoordinator(
        this.rulesDeps(),
        request,
        ownerId,
        id,
        patch,
      ),
    }));
  }

  deleteCoordinator(request: unknown, id: string): Promise<{ deleted: boolean }> {
    return this.withOwner(request, 'write', (ownerId) =>
      ruleOps.deleteScopedCoordinator(this.rulesDeps(), ownerId, id),
    );
  }

  listInboxRules(request: unknown): Promise<{ rules: M.InboxFilterRule[] }> {
    return this.withOwner(request, 'read', async (ownerId) => ({
      rules: await this.collector.ensureDefaultRules(ownerId),
    }));
  }

  createInboxRule(
    request: unknown,
    input: M.InboxFilterRuleCreateInput,
  ): Promise<{ rule: M.InboxFilterRule }> {
    return this.withOwner(request, 'write', async (ownerId) => ({
      rule: await ruleOps.createScopedInboxRule(this.rulesDeps(), request, ownerId, input),
    }));
  }

  updateInboxRule(
    request: unknown,
    id: string,
    patch: M.InboxFilterRulePatch,
  ): Promise<{ rule: M.InboxFilterRule }> {
    return this.withOwner(request, 'write', async (ownerId) => ({
      rule: await ruleOps.updateScopedInboxRule(this.rulesDeps(), request, ownerId, id, patch),
    }));
  }

  deleteInboxRule(request: unknown, id: string): Promise<{ deleted: boolean }> {
    return this.withOwner(request, 'write', async (ownerId) => {
      const deleted = await this.store.deleteInboxRule(ownerId, id);
      if (!deleted) throw new PierError('not_found', `过滤规则不存在（${id}）。`, 404);
      this.host.notifyWorkspaceChange();
      return { deleted: true };
    });
  }

  explainInboxRule(
    request: unknown,
    input: M.InboxRuleExplainRequest,
  ): Promise<{ evaluation: M.InboxRuleEvaluation }> {
    return this.withOwner(request, 'read', async (ownerId) => ({
      evaluation: await ruleOps.explainScopedInboxRule(this.rulesDeps(), ownerId, input),
    }));
  }

  flushTriageQueue(
    request: unknown,
    coordinatorId?: string,
  ): Promise<{ started: boolean; ok: boolean; coordinatorId?: string; error?: string }> {
    return this.withOwner(request, 'write', (ownerId) =>
      ruleOps.flushScopedTriageQueue(this.rulesDeps(), request, ownerId, coordinatorId),
    );
  }

  applyTriageDecisions(
    request: unknown,
    payload: M.TriageBatchPayload,
  ): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
    return this.withOwner(request, 'write', (ownerId) =>
      ruleOps.applyScopedTriageDecisions(this.rulesDeps(), request, ownerId, payload),
    );
  }

  retryTriageItem(request: unknown, itemId: string): Promise<{ ok: boolean }> {
    return this.withOwner(request, 'write', (ownerId) =>
      ruleOps.retryScopedTriageItem(this.rulesDeps(), request, ownerId, itemId),
    );
  }

  private updateOwnerPrefs(
    request: unknown,
    mutate: (p: M.BriefingOwnerPrefs, nowIso: string) => Partial<M.BriefingOwnerPrefs>,
  ): Promise<void> {
    return this.withOwner(request, 'write', (ownerId) =>
      statusOps.mutateOwnerPrefs({
        host: this.host,
        store: this.store,
        ownerId,
        nowIso: new Date(this.now()).toISOString(),
        mutate,
      }),
    );
  }

  async dismissOnboardingHint(req: unknown): Promise<{ onboardingHint: M.BriefingOnboardingHint }> {
    await this.updateOwnerPrefs(req, (p, nowIso) => ({
      hintDismissedAt: p.hintDismissedAt ?? nowIso,
    }));
    return { onboardingHint: (await this.getStatus(req)).onboardingHint };
  }

  activateOverview(req: unknown): Promise<M.BriefingStatusSnapshot> {
    return this.setOverviewVisibility(req, true);
  }

  async setOverviewVisibility(req: unknown, enabled: boolean): Promise<M.BriefingStatusSnapshot> {
    await this.updateOwnerPrefs(req, () => ({ overviewEnabled: enabled }));
    return this.getStatus(req);
  }

  async resetOnboardingHint(req: unknown): Promise<{ onboardingHint: M.BriefingOnboardingHint }> {
    await this.updateOwnerPrefs(req, () => ({ hintDismissedAt: undefined }));
    return { onboardingHint: (await this.getStatus(req)).onboardingHint };
  }

  listItems(
    request: unknown,
    query: Omit<ListBriefingItemsQuery, 'ownerId' | 'coordinatorIds' | 'visibleSessionIds'>,
  ): Promise<M.BriefingItem[]> {
    return this.withOwner(request, 'read', async (ownerId) => {
      await this.stateSync.reconcileInboxState(ownerId);
      return itemOps.listScopedBriefingItems(this.itemDeps(), request, ownerId, query);
    });
  }

  replyToItem(
    request: unknown,
    id: string,
    text: string,
    requestId?: string,
    options?: { forceAgentAuth?: boolean },
  ): Promise<{ item: M.BriefingItem; receipt: Receipt; requestId: string }> {
    return this.withOwner(request, 'write', (ownerId) =>
      itemOps.replyToBriefingItem(this.itemDeps(), request, ownerId, id, text, requestId, options),
    );
  }

  updateItemBucket(
    request: unknown,
    id: string,
    bucket: M.BriefingBucket,
    reason?: string,
  ): Promise<M.BriefingItem> {
    return this.withOwner(request, 'write', (ownerId) =>
      itemOps.updateScopedItemBucket(this.itemDeps(), ownerId, id, bucket, reason),
    );
  }

  markReviewDone(request: unknown, coordinatorId?: string): Promise<{ updated: number }> {
    return this.withOwner(request, 'write', async (ownerId) => {
      const updated = await this.store.markReviewItemsDone(
        ownerId,
        coordinatorId ? [M.GLOBAL_COORDINATOR_ID, coordinatorId] : undefined,
      );
      if (updated > 0) this.host.notifyWorkspaceChange();
      return { updated };
    });
  }

  resolveItem(request: unknown, id: string, note?: string): Promise<M.BriefingItem> {
    const nowIso = new Date(this.now()).toISOString();
    return this.withOwner(request, 'write', (o) =>
      itemOps.resolveScopedItem(this.itemDeps(), o, id, nowIso, note),
    );
  }

  snoozeItem(request: unknown, id: string, input: { minutes?: number; until?: string }) {
    return this.withOwner(request, 'write', (o) =>
      itemOps.snoozeScopedItem(this.itemDeps(), o, id, this.now(), input),
    );
  }

  dismissItem(request: unknown, id: string): Promise<M.BriefingItem> {
    const nowIso = new Date(this.now()).toISOString();
    return this.withOwner(request, 'write', (o) =>
      itemOps.dismissScopedItem(this.itemDeps(), o, id, nowIso),
    );
  }

  upsertCoordinatorItem(
    request: unknown,
    input: Parameters<typeof itemOps.upsertScopedCoordinatorItem>[3],
  ): Promise<M.BriefingItem> {
    return this.withOwner(request, 'write', (o) =>
      itemOps.upsertScopedCoordinatorItem(this.itemDeps(), request, o, input),
    );
  }

  triggerDigest(request: unknown, options?: { force?: boolean; coordinatorId?: string }) {
    return this.withOwner(request, 'write', (o) =>
      ruleOps.triggerScopedDigest(this.rulesDeps(), request, o, options?.coordinatorId),
    );
  }

  sendCoordinatorChat(
    request: unknown,
    text: string,
    options?: { requestId?: string; coordinatorId?: string },
  ) {
    return this.withOwner(request, 'write', (ownerId) =>
      coordOps.sendCoordinatorChatMessage({
        host: this.host,
        store: this.store,
        request,
        ownerId,
        text,
        requestId: options?.requestId,
        coordinatorId: options?.coordinatorId,
        assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
      }),
    );
  }

  createCoordinatorSession(
    request: unknown,
    input: {
      coordinatorId?: string;
      agent: string;
      cwd?: string;
      deviceId?: string;
      initialText?: string;
    },
  ) {
    return this.withOwner(request, 'write', (ownerId) =>
      coordOps.createCoordinatorSessionForInstance({
        host: this.host,
        store: this.store,
        scheduler: this.scheduler,
        triageQueue: this.triageQueue,
        request,
        ownerId,
        ...input,
        assertSessionAccess: (sessionId) => this.assertSessionAccess(request, 'reply', sessionId),
      }),
    );
  }

  getConfig(request: unknown, coordinatorId?: string) {
    return this.withOwner(request, 'read', (o) =>
      ruleOps.getScopedConfig(this.rulesDeps(), request, o, coordinatorId),
    );
  }

  updateConfig(request: unknown, patch: M.BriefingConfigPatch): Promise<M.BriefingConfig> {
    return this.withOwner(request, 'write', (o) =>
      ruleOps.updateScopedConfig(this.rulesDeps(), request, o, patch),
    );
  }

  listMemories(request: unknown, coordinatorId?: string): Promise<M.BriefingMemoryEntry[]> {
    return this.withOwner(request, 'read', (o) =>
      itemOps.listScopedMemories(this.itemDeps(), request, o, coordinatorId),
    );
  }

  upsertMemory(
    request: unknown,
    key: string,
    input: {
      coordinatorId?: string;
      title: string;
      content: string;
      updatedBy?: string;
      createOnly?: boolean;
    },
  ): Promise<M.BriefingMemoryEntry> {
    return this.withOwner(request, 'write', (o) =>
      itemOps.upsertScopedMemory(this.itemDeps(), request, o, key, input),
    );
  }

  deleteMemory(request: unknown, key: string, coordinatorId?: string) {
    return this.withOwner(request, 'write', (o) =>
      itemOps.deleteScopedMemory(this.itemDeps(), request, o, key, coordinatorId),
    );
  }

  listAudits(request: unknown, limit = 50, coordinatorId?: string) {
    return this.withOwner(request, 'read', (o) =>
      itemOps.listScopedAudits(this.itemDeps(), request, o, limit, coordinatorId),
    );
  }

  recordAudit(
    request: unknown,
    input: {
      coordinatorId?: string;
      sessionId?: string;
      sessionTitle?: string;
      action: string;
      summary: string;
      requestId?: string;
    },
    options?: { forceAgentAuth?: boolean },
  ): Promise<M.BriefingAuditRecord> {
    return this.withOwner(request, 'write', (o) =>
      itemOps.recordScopedAudit(this.itemDeps(), request, o, input, options),
    );
  }
}

export type BriefingBucket = M.BriefingBucket;
export type BriefingItemStatus = M.BriefingItemStatus;
export type BriefingPriority = M.BriefingPriority;
export type BriefingSource = M.BriefingSource;
